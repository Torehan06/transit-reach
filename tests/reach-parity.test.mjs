// The shared engine must reproduce Transit Reach's published coverage numbers.
//  1. always: a committed synthetic dataset whose expected numbers come from scipy on the unencoded graph;
//  2. REACH_DATA_DIR=<dir containing reach/v<N>>: every built city against its manifest.check
//     (reference values written by the Transit Reach code path, see docs/reach-data.md "Parity");
//  3. when public/data/summary.json also exists: manifest.check against the published summary, reported per city.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { register } from 'node:module';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

register('./ts-loader.mjs', import.meta.url);
const { parseCity } = await import('../packages/reach-engine/src/city.ts');

const MODES = 'mtcbfu';
const read = (dir, name) => new Uint8Array(readFileSync(join(dir, name)));
const json = (dir, name) => JSON.parse(readFileSync(join(dir, name), 'utf8'));

function loadFrom(dir, id) {
  return parseCity({ id, stations: json(dir, 'stations.json'), lines: json(dir, 'lines.json'), walk: read(dir, 'walk.bin'), pop: read(dir, 'pop.bin') });
}

/**
 * Compare the engine with a manifest.check; returns the worst relative population error.
 * The files quantise weights to 1 mm and snaps to 1 cm, so a cell within 5 cm of a threshold may fall either
 * side: the reference must lie between the engine's values at (distance - 5 cm) and (distance + 5 cm).
 */
function checkCity(city, check) {
  let worst = 0;
  assert.ok(Math.abs(city.totalPopulation - check.totalPopulation) <= Math.max(1, check.totalPopulation * 1e-4), `total population ${city.totalPopulation} vs ${check.totalPopulation}`);
  assert.equal(city.cellCount, check.totalCells);
  for (const [modes, ref] of Object.entries(check.byModes)) {
    const sel = { modes: [...modes] };
    check.distancesM.forEach((d, i) => {
      const lo = city.coverage(sel, d - 0.05), mid = city.coverage(sel, d), hi = city.coverage(sel, d + 0.05);
      assert.ok(lo.cells <= ref.cells[i] && ref.cells[i] <= hi.cells, `${modes} @ ${d} m: cells ${ref.cells[i]} outside [${lo.cells}, ${hi.cells}]`);
      // reference sums are whole residents and the files store 0.01-resident cells: 1 + 5 sigma of that rounding
      const slack = 1 + 0.015 * Math.sqrt(ref.cells[i]);
      assert.ok(lo.population - slack <= ref.population[i] && ref.population[i] <= hi.population + slack, `${modes} @ ${d} m: population ${ref.population[i]} outside [${lo.population}, ${hi.population}] +/- ${slack}`);
      worst = Math.max(worst, Math.abs(mid.population - ref.population[i]) / Math.max(1, ref.population[i]));
    });
  }
  return worst;
}

test('synthetic fixture: engine coverage equals scipy on the unencoded graph, for every mode set and distance', () => {
  const dir = fileURLToPath(new URL('./fixtures/reach/synth', import.meta.url));
  const city = loadFrom(dir, 'synth');
  const manifest = json(dir, 'manifest.json');
  assert.ok(Object.keys(manifest.check.byModes).length >= 7);
  const worst = checkCity(city, manifest.check);
  assert.ok(worst < 1e-9);
  // area is the cell count
  const r = city.coverage({ modes: ['m'] }, 800);
  assert.equal(r.areaKm2, r.cells * 0.01);
});

const dataRoot = process.env.REACH_DATA_DIR;
const real = dataRoot && existsSync(dataRoot);
if (real) {
  const versions = readdirSync(join(dataRoot, 'reach')).filter(d => /^v\d+$/.test(d));
  for (const v of versions) {
    const root = join(dataRoot, 'reach', v);
    const index = json(root, 'index.json');
    const summaryPath = fileURLToPath(new URL('../public/data/summary.json', import.meta.url));
    const summary = existsSync(summaryPath) ? JSON.parse(readFileSync(summaryPath, 'utf8')).cities : null;
    for (const entry of index.cities) {
      test(`reach ${v} ${entry.id}: engine reproduces the Transit Reach curves in manifest.check`, () => {
        const dir = join(root, entry.id);
        const city = loadFrom(dir, entry.id);
        const manifest = json(dir, 'manifest.json');
        const worst = checkCity(city, manifest.check);
        console.log(`# ${entry.id}: ${Object.keys(manifest.check.byModes).length} mode sets x ${manifest.check.distancesM.length} distances, worst relative population error ${worst.toExponential(2)}`);
        if (summary?.[entry.id]) {
          const cur = summary[entry.id].pop_curves;
          const all = Object.keys(manifest.check.byModes).sort((a, b) => b.length - a.length)[0];
          const mask = [...all].reduce((m, c) => m | (1 << MODES.indexOf(c)), 0);
          const published = cur?.[String(mask)];
          if (published) {
            const i800 = manifest.check.distancesM.indexOf(800);
            const mine = manifest.check.byModes[all].population[i800], theirs = published[8];
            console.log(`# ${entry.id}: published summary @800 m, all modes: ${theirs} vs this dataset ${mine} (${((mine - theirs) / Math.max(1, theirs) * 100).toFixed(2)} %)`);
          }
        }
      });
    }
  }
}
