import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

register('../../../tests/ts-loader.mjs', import.meta.url);
const { parseCity } = await import('../src/city.ts');
const { decodeWalk, decodePop } = await import('../src/codec.ts');
const { encodeWalk, encodePop, gridCity } = await import('./encode.ts');

const W = 21, H = 21;

/** Grid city: a cell on every node (30 m snap, 10 residents); stations given as [mode, x, y]. */
function city({ stations = [], lines = [], w = W, h = H, extraCells = [] } = {}) {
  const g = gridCity(w, h);
  const cells = [];
  for (let i = 0; i < w * h; i++) cells.push([i, 30, 10]);
  cells.push(...extraCells);
  return {
    g,
    c: parseCity({
      id: 'grid',
      stations: { v: 1, city: 'grid', stations: stations.map(([mode, x, y], id) => [id, `S${id}`, mode, g.lat[y * w + x], g.lon[y * w + x], 1, [[y * w + x, 5]]]) },
      lines: { v: 1, models: {}, lines },
      walk: encodeWalk(g), pop: encodePop(cells),
    }),
  };
}
const manhattan = (x, y, sx, sy) => Math.abs(x - sx) + Math.abs(y - sy);

test('walk.bin and pop.bin round-trip', () => {
  const g = gridCity(5, 4);
  const walk = decodeWalk(encodeWalk(g));
  assert.equal(walk.n, 20);
  assert.equal(walk.edgeA.length, g.edges.length);
  assert.ok(walk.edgeW.every(w => w === 100));
  assert.ok(Math.abs(walk.lon[7] - g.lon[7]) < 1e-6);
  const pop = decodePop(encodePop([[3, 12.34, 56.78], [-1, 0, 0], [3, 1, 2]]));
  assert.equal(pop.count, 3);
  assert.deepEqual([...pop.node], [-1, 3, 3]);
  assert.ok(Math.abs(pop.totalPop - 58.78) < 1e-9);
});

test('walkFrom matches Manhattan distance on a grid', () => {
  const { g, c } = city();
  const d = c.walkFrom([g.at(3, 4)]);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) assert.ok(Math.abs(d[y * W + x] - 100 * manhattan(x, y, 3, 4)) < 0.5, `${x},${y}`);
  const limited = c.walkFrom([g.at(0, 0)], { maxMetres: 250 });
  assert.ok(Math.abs(limited[2] - 200) < 0.5); assert.equal(limited[3], Infinity);
  // two sources: nearest wins
  const two = c.walkFrom([g.at(0, 0), g.at(20, 0)]);
  assert.ok(Math.abs(two[10] - 1000) < 0.5); assert.ok(Math.abs(two[15] - 500) < 0.5);
});

test('walkFrom snaps off-network points onto the nearest street segment', () => {
  const { g, c } = city();
  const [lon, lat] = g.at(5, 5);
  const off = [lon + 0.5 * (g.at(6, 5)[0] - lon), lat + 20 / 111195]; // halfway along an edge, 20 m north of it
  const d = c.walkFrom([off]);
  const base = 5 * W + 5, next = 5 * W + 6;
  assert.ok(Math.abs(d[base] - Math.hypot(50, 20) * 0 - (20 + 50)) < 0.5, String(d[base]));
  assert.ok(Math.abs(d[next] - 70) < 0.5);
  assert.ok(Math.abs(c.snap(off).offsetM - 20) < 0.5);
  assert.equal(c.snap([lon + 1, lat]), null); // far away: nothing within 400 m
});

test('coverage equals a brute-force count and is monotone in distance', () => {
  const { c } = city({ stations: [['m', 0, 0], ['m', 20, 20], ['t', 10, 10]] });
  const brute = (stations, metres) => {
    let cells = 0;
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const d = Math.min(...stations.map(([sx, sy]) => 5 + 100 * manhattan(x, y, sx, sy)));
      if (d + 30 <= metres) cells++;
    }
    return cells;
  };
  for (const metres of [100, 400, 800, 1600]) {
    const r = c.coverage({ modes: ['m'] }, metres);
    assert.equal(r.cells, brute([[0, 0], [20, 20]], metres), `m ${metres}`);
    assert.equal(r.population, r.cells * 10);
    assert.ok(Math.abs(r.areaKm2 - r.cells * 0.01) < 1e-12);
    const all = c.coverage('all', metres);
    assert.equal(all.cells, brute([[0, 0], [20, 20], [10, 10]], metres));
    assert.ok(all.cells >= r.cells);
  }
  assert.equal(c.coverage({ ids: [2] }, 800).cells, 113 /* diamond of radius 7 around the centre */);
  assert.equal(c.coverage('all', 800).totalPopulation, W * H * 10);
});

test('hypothetical and removed stations change coverage as expected', () => {
  const { g, c } = city({ stations: [['m', 0, 0]] });
  const base = c.coverage('all', 800);
  const [lon, lat] = g.at(15, 15);
  const withNew = c.coverage('all', 800, { stations: [{ lon, lat, mode: 'm' }] });
  assert.ok(withNew.cells > base.cells);
  // same result as a real station at the same place (within the connector offset, which is 0 here vs 5 m)
  const real = city({ stations: [['m', 0, 0], ['m', 15, 15]] }).c.coverage('all', 800);
  assert.ok(Math.abs(withNew.cells - real.cells) <= 12);
  assert.equal(c.coverage('all', 800, { removeStations: [0] }).cells, 0);
  assert.equal(c.coverage({ modes: ['t'] }, 800, { stations: [{ lon, lat, mode: 'm' }] }).cells, 0);
});

const line = (id, mode, stops, ride, headwayMin) => ({ id, mode, ref: `L${id}`, name: `L${id}`, stops, rideSec: ride, headwayMin, src: { stops: 't', ride: 't', headway: 't' } });

test('reachFrom without lines is a walking isochrone', () => {
  const { g, c } = city();
  const r = c.reachFrom(g.at(10, 10), { minutes: [5, 10, 15] });
  const speed = 1.34;
  for (const th of r.thresholds) {
    let cells = 0;
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if ((100 * manhattan(x, y, 10, 10)) / speed + 30 / speed <= th.minutes * 60) cells++;
    assert.equal(th.cells, cells, `${th.minutes} min`);
    assert.equal(th.population, cells * 10);
    assert.equal(th.nodes.length, [...r.seconds].filter(s => s <= th.minutes * 60).length);
  }
  assert.ok(r.thresholds[0].cells < r.thresholds[1].cells && r.thresholds[1].cells < r.thresholds[2].cells);
  assert.ok(r.seconds[10 * W + 10] < 0.2);
});

test('riding a line: wait + ride + egress, exactly', () => {
  // stations at (0,10) and (20,10); one direction line with 10 min headway, 600 s ride
  const { g, c } = city({ stations: [['m', 0, 10], ['m', 20, 10]], lines: [line(0, 'm', [0, 1], [600], 10)] });
  const r = c.reachFrom(g.at(0, 10), { minutes: [15, 30], transferPenaltyMin: 3 });
  const speed = 1.34;
  // board at once (connector 5 m), wait 300 s, ride 600 s, egress 5 m to node (20,10)
  const expected = 5 / speed + 300 + 600 + 5 / speed;
  assert.ok(Math.abs(r.seconds[10 * W + 20] - expected) < 0.05, `${r.seconds[10 * W + 20]} vs ${expected}`);
  // walking alone would take 2000 m / 1.34 = 1492 s: the train wins
  assert.ok(r.seconds[10 * W + 20] < 2000 / speed);
  // modes: [] forbids riding
  const walkOnly = c.reachFrom(g.at(0, 10), { minutes: [15, 30], modes: [] });
  assert.ok(walkOnly.seconds[10 * W + 20] > 1400);
  assert.ok(r.thresholds[1].cells > walkOnly.thresholds[1].cells);
  // the other direction does not exist
  const back = c.reachFrom(g.at(20, 10), { minutes: [15], modes: ['m'] });
  assert.ok(back.seconds[10 * W + 0] > 1400);
});

test('transfers cost the penalty and cannot be dodged by walking out and back in', () => {
  // L0: S0 (0,10) -> S1 (10,10); L1: S1 -> S2 (20,10). Same station S1.
  const stations = [['m', 0, 10], ['m', 10, 10], ['m', 20, 10]];
  const lines = [line(0, 'm', [0, 1], [300], 6), line(1, 'm', [1, 2], [300], 6)];
  const { g, c } = city({ stations, lines });
  const speed = 1.34;
  const r0 = c.reachFrom(g.at(0, 10), { minutes: [45], transferPenaltyMin: 3 });
  const exp0 = 5 / speed + 180 + 300 + (3 * 60 + 180) + 300 + 5 / speed;
  assert.ok(Math.abs(r0.seconds[10 * W + 20] - exp0) < 0.05, `${r0.seconds[10 * W + 20]} vs ${exp0}`);
  // with a 10 min penalty, getting off and walking the last 1000 m beats the transfer
  const r1 = c.reachFrom(g.at(0, 10), { minutes: [45], transferPenaltyMin: 10 });
  const walkLast = 5 / speed + 180 + 300 + 5 / speed + 1000 / speed;
  assert.ok(walkLast < exp0 + 7 * 60);
  assert.ok(Math.abs(r1.seconds[10 * W + 20] - walkLast) < 0.05, String(r1.seconds[10 * W + 20]));
  // a dominated penalty never makes things faster
  assert.ok(r1.seconds[10 * W + 20] >= r0.seconds[10 * W + 20] - 1e-3);
});

test('hypothetical line gives a model-based ride time and what-if reach grows', () => {
  const { g, c } = city({ stations: [] });
  const stations = [{ lon: g.at(0, 10)[0], lat: g.at(0, 10)[1], mode: 'm' }, { lon: g.at(20, 10)[0], lat: g.at(20, 10)[1], mode: 'm' }];
  const base = c.reachFrom(g.at(0, 10), { minutes: [20] });
  const withLine = c.reachFrom(g.at(0, 10), { minutes: [20], hypothetical: { stations, lines: [{ mode: 'm', stops: [{ hypothetical: 0 }, { hypothetical: 1 }], headwayMin: 4 }] } });
  assert.ok(withLine.thresholds[0].population > base.thresholds[0].population);
  // 2000 m x 1.15 / (33/3.6) + 30 s dwell = 281 s, wait 120 s
  const t = withLine.seconds[10 * W + 20];
  assert.ok(Math.abs(t - (120 + 281)) < 25, String(t)); // connectors are snapped (0 m offset), egress within a few seconds
});

test('deterministic, and fast on a large grid', () => {
  const w = 400, h = 400;
  const { g, c } = city({ w, h, stations: [['m', 5, 5], ['m', 395, 395]], lines: [line(0, 'm', [0, 1], [900], 5)] });
  const t0 = performance.now();
  const a = c.reachFrom(g.at(200, 200), { minutes: [15, 30, 45] });
  const ms = performance.now() - t0;
  const b = c.reachFrom(g.at(200, 200), { minutes: [15, 30, 45] });
  assert.deepEqual(a.thresholds.map(t => [t.cells, t.population]), b.thresholds.map(t => [t.cells, t.population]));
  assert.ok(a.seconds.every((v, i) => v === b.seconds[i]));
  console.log(`# reachFrom on ${w * h} nodes: ${ms.toFixed(0)} ms`);
  assert.ok(ms < 3000, `${ms} ms`);
  const t1 = performance.now(); c.coverage('all', 800); console.log(`# coverage: ${(performance.now() - t1).toFixed(0)} ms`);
});
