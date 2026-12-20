import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
register('./ts-loader.mjs', import.meta.url);
const { serviceFeatures } = await import('../src/station-catalog.ts');
const { computeCityCoverage, DEFAULT_DISTANCE_M } = await import('../src/stats.ts');
const read = path => JSON.parse(readFileSync(new URL('../public/' + path, import.meta.url)));
const catalog = read('network/istanbul.json');
const summary = read('network/summary.json');

test('M12 includes display-only exceptions and merged transfer markers', () => {
  const points = serviceFeatures(catalog).features.filter(f => f.geometry.type === 'Point');
  assert.equal(points.length, 11);
  assert.deepEqual(points.filter(f => f.properties.closed).map(f => f.properties.label), [
    'M12 · Atakent · Not yet open',
    'M12 · SBÜ Ümraniye Eğitim ve Araştırma Hastanesi · Not yet open',
  ]);
  for (const transfer of ['Tütüncü Mehmet Efendi ↔ Marmaray', 'Yenisahra ↔ M4', 'Çarşı ↔ M5'])
    assert.ok(points.some(f => f.properties.label.endsWith(transfer)));
  assert.deepEqual(serviceFeatures().features, []);
});

test('published station totals and 800 m coverage match the shared engine reference', () => {
  const city = summary.cities.istanbul;
  const modes = new Set('mtcbfu');
  const check = read('reach/v2/istanbul/manifest.json').check;
  const i = check.distancesM.indexOf(800);
  assert.ok(i >= 0);
  const stats = computeCityCoverage(city, modes, 800, summary.bucket_step_m);
  assert.equal(stats.activeStations, catalog.stations.filter(s => s[5]).length);
  assert.equal(stats.coveredPop, check.byModes.mtcbfu.population[i]);
  assert.equal(stats.coveredAreaKm2, check.byModes.mtcbfu.cells[i] * 0.01);
  const mile = computeCityCoverage(city, modes, DEFAULT_DISTANCE_M, summary.bucket_step_m);
  assert.equal(Math.round(mile.coveredPop), 10197032);
  assert.equal(mile.coveredAreaKm2.toFixed(2), '569.27');
});
