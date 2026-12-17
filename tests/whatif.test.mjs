import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

register('./ts-loader.mjs', import.meta.url);
const { parseCity } = await import('../packages/reach-engine/src/city.ts');
const { encodeWalk, encodePop, gridCity } = await import('../packages/reach-engine/tests/encode.ts');
const M = await import('../src/whatif-model.ts');

const W = 41, H = 41;
/** 41 x 41 grid, 100 m streets, 10 residents on every node (30 m snap), one existing metro line of 2 stations. */
function city({ lines = true } = {}) {
  const g = gridCity(W, H);
  const cells = [];
  for (let i = 0; i < W * H; i++) cells.push([i, 30, 10]);
  const at = (x, y) => y * W + x;
  const stations = [['m', 2, 2], ['m', 10, 2]];
  return {
    g,
    c: parseCity({
      id: 'grid',
      stations: { v: 1, city: 'grid', stations: stations.map(([mode, x, y], id) => [id, `S${id}`, mode, g.lat[at(x, y)], g.lon[at(x, y)], 1, [[at(x, y), 5]]]) },
      lines: { v: 1, models: {}, lines: lines ? [
        { id: 0, mode: 'm', ref: 'A', name: 'A', stops: [0, 1], rideSec: [120], headwayMin: 5, src: { stops: 'osm-route-relation', ride: 'model', headway: 'model-default' } },
        { id: 1, mode: 'm', ref: 'A', name: 'A', stops: [1, 0], rideSec: [120], headwayMin: 5, src: { stops: 'osm-route-relation', ride: 'model', headway: 'model-default' } },
      ] : [] },
      walk: encodeWalk(g), pop: encodePop(cells),
    }),
  };
}
const nodesWithin = (cx, cy, metres) => {
  let n = 0;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (100 * (Math.abs(x - cx) + Math.abs(y - cy)) + 30 <= metres) n++;
  return n;
};

test('state survives the URL round trip', () => {
  const s = M.emptyState('t');
  s.headwayMin = 7.5; s.speedKmh = 24;
  s.line = [{ lon: 10.0123, lat: 50.1234 }, { lon: 10.0234, lat: 50.1301 }, { lon: 10.0201, lat: 50.1355 }];
  s.extras = [{ lon: 10.03, lat: 50.12 }];
  s.origin = [10.02, 50.13];
  const raw = M.encodeState(s);
  assert.match(raw, /^[mtcbfu]_[0-9.]*_[0-9.]*_[-0-9a-z.]*_[-0-9a-z.]*_[-0-9a-z.]*$/);
  const back = M.decodeState(raw);
  assert.equal(back.mode, 't'); assert.equal(back.headwayMin, 7.5); assert.equal(back.speedKmh, 24);
  assert.equal(back.line.length, 3); assert.equal(back.extras.length, 1);
  for (let i = 0; i < 3; i++) assert.ok(Math.abs(back.line[i].lon - s.line[i].lon) < 1e-5 && Math.abs(back.line[i].lat - s.line[i].lat) < 1e-5);
  assert.ok(Math.abs(back.origin[0] - 10.02) < 1e-5);
  assert.equal(M.encodeState(M.emptyState()), null);
  assert.equal(M.decodeState('x_1_2_3_4_5'), null);
  assert.equal(M.decodeState('m_999999__a.b__'), null);
});

test('old sk= links still decode and become stations along the sketch', () => {
  const sk = M.encodeSketch([[32.85, 39.9], [32.9, 39.93]], 800);
  const dec = M.decodeSketch(sk);
  assert.equal(dec.spacing, 800); assert.equal(dec.vertices.length, 2);
  const s = M.stateFromSketch(dec);
  assert.equal(s.mode, 'm');
  assert.ok(s.line.length >= 5, String(s.line.length));
  const d = M.haversine([s.line[0].lon, s.line[0].lat], [s.line[1].lon, s.line[1].lat]);
  assert.ok(Math.abs(d - 800) < 5, String(d));
  assert.equal(M.decodeSketch('999_abc'), null);
});

test('walk coverage change equals the residents on the new station catchment', () => {
  const { g, c } = city();
  const s = M.emptyState('m');
  const [lon, lat] = g.at(30, 30); // far from the two existing stations
  s.extras = [{ lon, lat }];
  const r = M.computeWhatIf(c, s, true);
  const added = r.walk.after.population - r.walk.before.population;
  assert.equal(added, 10 * nodesWithin(30, 30, 800));
  assert.ok(r.walk.after.areaKm2 > r.walk.before.areaKm2);
  assert.equal(r.stationsIgnored, 0);
  assert.equal(r.walk.totalPopulation, 10 * W * H);
  // the before number is the engine's own, untouched by the scenario
  assert.equal(r.walk.before.population, c.coverage('all', 800).population);
});

test('a station on top of an existing one adds nothing; a station off the street network is reported', () => {
  const { g, c } = city();
  const s = M.emptyState('m');
  s.extras = [{ lon: g.at(2, 2)[0], lat: g.at(2, 2)[1] }, { lon: 11, lat: 55 }];
  const r = M.computeWhatIf(c, s, true);
  assert.equal(r.walk.after.population, r.walk.before.population);
  assert.equal(r.stationsIgnored, 1);
});

test('a new line adds both walk coverage and 30-minute reach, with the assumed speed and headway', () => {
  const { g, c } = city();
  const s = M.emptyState('m');
  s.line = [g.at(20, 30), g.at(26, 30), g.at(32, 30), g.at(38, 30)].map(([lon, lat]) => ({ lon, lat }));
  s.origin = g.at(20, 30);
  const r = M.computeWhatIf(c, s, true);
  const added = r.walk.after.population - r.walk.before.population;
  assert.ok(added > 10 * nodesWithin(20, 30, 800), 'four stations cover more than one');
  assert.ok(r.reach.after.population > r.reach.before.population, 'riding the new line reaches more residents');
  assert.equal(r.reach.originOnStreet, true);
  assert.equal(r.line.stops, 4);
  assert.ok(Math.abs(r.line.lengthKm - 1.8) < 0.02);
  // slower train + longer headway gives a smaller 30-minute gain
  const slow = { ...s, speedKmh: 8, headwayMin: 40 };
  const rs = M.computeWhatIf(c, slow, true);
  assert.ok(rs.reach.after.population - rs.reach.before.population < r.reach.after.population - r.reach.before.population);
  assert.equal(rs.walk.after.population, r.walk.after.population, 'walk coverage does not depend on speed or headway');
  // matches a direct engine call
  const { hypothetical } = M.toHypothetical(s);
  const direct = c.reachFrom(s.origin, { minutes: [30], modes: M.ALL_MODES, hypothetical }).thresholds[0];
  assert.equal(r.reach.after.population, direct.population);
});

test('the 30-minute figure is not computed when the city has no lines', () => {
  const { g, c } = city({ lines: false });
  const s = M.emptyState('m');
  s.line = [g.at(5, 5), g.at(12, 5)].map(([lon, lat]) => ({ lon, lat }));
  const r = M.computeWhatIf(c, s, false);
  assert.equal(r.reach, null);
  assert.ok(r.walk.after.population > r.walk.before.population);
});

test('interchange matching and nearest segment helpers', () => {
  const existing = [{ id: 7, lon: 10, lat: 50 }];
  const near = M.nearestExisting(existing, [10.0003, 50]);
  assert.equal(near.id, 7);
  assert.equal(M.nearestExisting(existing, [10.01, 50]), null);
  const s = M.matchInterchanges({ ...M.emptyState(), line: [{ lon: 10.0001, lat: 50 }, { lon: 10.05, lat: 50 }] }, existing);
  assert.equal(s.line[0].station, 7);
  assert.equal(s.line[1].station, undefined);
  const seg = M.nearestSegment([{ lon: 10, lat: 50 }, { lon: 10.02, lat: 50 }, { lon: 10.02, lat: 50.02 }], [10.021, 50.01]);
  assert.equal(seg.index, 1);
  assert.ok(seg.metres < 80);
  // an interchange stop is a line stop of the existing station, not a new one
  const hyp = M.toHypothetical({ ...M.emptyState(), line: [{ lon: 10, lat: 50, station: 7 }, { lon: 10.1, lat: 50 }] });
  assert.equal(hyp.fresh, 1);
  assert.deepEqual(hyp.hypothetical.lines[0].stops, [{ station: 7 }, { hypothetical: 0 }]);
});
