import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';

register('./ts-loader.mjs', import.meta.url);
const { corridorAvailable, scheduleWindows, encodeAnalysis, decodeCorridor } = await import('../src/frequent-rule.ts');

const sched = {
  windowStart: '08:00', windowEnd: '09:00', stationIds: [1, 2], corridorStationIds: [1, 2, 3],
  windows: [
    { windowStart: '07:00', windowEnd: '09:00', stationIds: [1], corridorStationIds: [1, 4] },
    { windowStart: '08:00', windowEnd: '09:00', stationIds: [9], corridorStationIds: [9] }, // duplicate of default: skipped
  ],
};

test('strict rule is the default and keeps the existing figures', () => {
  const w = scheduleWindows(sched, false);
  assert.deepEqual(w.map(x => x.ids), [[1, 2], [1]]);
  assert.equal(w[0].label, '08:00–09:00 (default)');
});
test('corridor rule switches every window, including per-window sets', () => {
  assert.deepEqual(scheduleWindows(sched, true).map(x => x.ids), [[1, 2, 3], [1, 4]]);
});
test('corridor is unavailable and ignored when any set is missing', () => {
  const noTop = { ...sched, corridorStationIds: undefined };
  const noWin = { ...sched, windows: [{ windowStart: '07:00', windowEnd: '09:00', stationIds: [1] }] };
  for (const s of [noTop, noWin]) {
    assert.equal(corridorAvailable(s), false);
    assert.deepEqual(scheduleWindows(s, true).map(x => x.ids), scheduleWindows(s, false).map(x => x.ids));
  }
  assert.equal(corridorAvailable(sched), true);
});
test('hash round-trip: corridor flag persists, old links stay strict', () => {
  assert.equal(encodeAnalysis([[], []], [], false), null);
  const raw = encodeAnalysis([[], []], [], true);
  assert.equal(decodeCorridor(raw), true);
  const withSketch = encodeAnalysis([[[1, 2], [3, 4]], []], [], true);
  assert.equal(decodeCorridor(withSketch), true);
  assert.deepEqual(JSON.parse(withSketch).p[0], [[1, 2], [3, 4]]);
  const strict = encodeAnalysis([[[1, 2], [3, 4]], []], [], false);
  assert.equal(decodeCorridor(strict), false);
  assert.equal(decodeCorridor('{"p":[[[1,2]]],"w":[]}'), false); // pre-corridor link
  assert.equal(decodeCorridor(null), false);
  assert.equal(decodeCorridor('not json'), false);
});
(process.env.TR_DATA_UNAVAILABLE === '1' ? test.skip : test)('real schedule files expose consistent corridor sets (supersets of strict)', () => {
  for (const city of ['utrecht', 'amsterdam']) {
    const s = JSON.parse(readFileSync(new URL(`../public/data/schedules/${city}.json`, import.meta.url), 'utf8'));
    assert.equal(corridorAvailable(s), true);
    const strict = scheduleWindows(s, false), pooled = scheduleWindows(s, true);
    strict.forEach((w, i) => assert.ok(w.ids.every(id => pooled[i].ids.includes(id))));
  }
});
