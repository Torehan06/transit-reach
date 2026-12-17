import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';

register('./ts-loader.mjs', import.meta.url);
const { rankRows, displayCells } = await import('../src/ranking.ts');
const { buildRankingCsv, csvColumns, URBAN_BOUNDARY_DEFINITION } = await import('../src/csv.ts');
const { MODES } = await import('../src/types.ts');
const { continentOf } = await import('../src/regions.ts');

// CI sets TR_DATA_UNAVAILABLE=1 only when the pinned data release cannot be downloaded (see test.yml).
// These tests need the real generated summary.json and are reported as skipped then, never silently passed.
const dataMissing = process.env.TR_DATA_UNAVAILABLE === '1';
const dtest = dataMissing ? test.skip : test;
const manifest = dataMissing ? null : JSON.parse(readFileSync(new URL('../public/data/summary.json', import.meta.url), 'utf8'));
const all = new Set(MODES.map(m => m.code));

/** Minimal RFC 4180 parser for the generated CSV. */
function parseCsv(text) {
  const rows = []; let row = [], cur = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) { if (ch === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += ch; }
    else if (ch === '"') q = true;
    else if (ch === ',') { row.push(cur); cur = ''; }
    else if (ch === '\r') { /* skip */ }
    else if (ch === '\n') { row.push(cur); rows.push(row); row = []; cur = ''; }
    else cur += ch;
  }
  return rows;
}

const states = [
  { distanceM: 800, unit: 'km', modes: all, region: 'All', sortKey: 'popPct' },
  { distanceM: 1200, unit: 'mi', modes: new Set(['m', 't']), region: 'All', sortKey: 'coveredPop' },
  { distanceM: 400, unit: 'km', modes: new Set(['c']), region: 'Europe', sortKey: 'name' },
  { distanceM: 1609, unit: 'mi', modes: all, region: 'Asia', sortKey: 'stations' },
  { distanceM: 800, unit: 'km', modes: all, region: 'All', sortKey: 'median' },
  { distanceM: 800, unit: 'km', modes: all, region: 'All', sortKey: 'diag' },
  { distanceM: 800, unit: 'km', modes: new Set(), region: 'All', sortKey: 'areaPct' },
];

for (const [i, s] of states.entries()) {
  for (const area of ['city', 'urban']) {
    dtest(`csv matches table rows: state ${i}, ${area}`, () => {
      const rows = rankRows(manifest, { modes: s.modes, distanceM: s.distanceM, region: s.region, sortKey: s.sortKey });
      assert.ok(s.region !== 'All' || rows.length > 50, 'expected many rows');
      const generated = '2026-01-02T03:04:05.000Z';
      const csv = buildRankingCsv(rows, { distanceM: s.distanceM, unit: s.unit, modes: s.modes, area, generated, hasNres: false });
      const parsed = parseCsv(csv);
      const header = parsed[0];
      assert.deepEqual(header, csvColumns(false));
      assert.equal(parsed.length - 1, rows.length, 'row count');
      const col = name => header.indexOf(name);
      rows.forEach((row, idx) => {
        const rec = parsed[idx + 1]; const d = displayCells(row);
        assert.equal(rec[col('Rank')], String(idx + 1));
        assert.equal(rec[col('City')], d.name);
        assert.equal(rec[col('Population covered (%)')], d.popPct);
        assert.equal(rec[col('Area covered (%)')], d.areaPct);
        assert.equal(rec[col('Median walk')], d.median);
        assert.equal(rec[col('Stations')], String(d.stations));
        assert.equal(rec[col('Walk threshold (m)')], String(s.distanceM));
        assert.equal(rec[col('Unit')], s.unit);
        assert.equal(rec[col('Export generated')], generated);
        assert.equal(rec[col('Boundary definition')], area === 'urban' ? URBAN_BOUNDARY_DEFINITION : row.city.boundary_desc.replace(/^(?=[=+@-])/, "'"));
        if (s.region !== 'All') assert.equal(continentOf(row.city), s.region);
      });
      // order matches the declared sort
      const key = { popPct: r => -r.stats.popPct, areaPct: r => -r.stats.areaPct, coveredPop: r => -r.stats.coveredPop, stations: r => -r.stats.activeStations }[s.sortKey];
      if (key) for (let k = 1; k < rows.length; k++) assert.ok(key(rows[k - 1]) <= key(rows[k]));
      if (s.sortKey === 'name') for (let k = 1; k < rows.length; k++) assert.ok(rows[k - 1].city.name.localeCompare(rows[k].city.name) <= 0);
    });
  }
}

dtest('modes column lists selected modes and formula-like text is neutralised', () => {
  const rows = rankRows(manifest, { modes: new Set(['m', 't']), distanceM: 800, region: 'All', sortKey: 'name' }).slice(0, 2);
  rows[0] = { ...rows[0], city: { ...rows[0].city, name: '=HYPERLINK("x")' } };
  const csv = buildRankingCsv(rows, { distanceM: 800, unit: 'km', modes: new Set(['m', 't']), area: 'city', generated: 'x', hasNres: false });
  const parsed = parseCsv(csv);
  assert.equal(parsed[1][parsed[0].indexOf('Selected transit modes')], 'Metro, Tram/LRT');
  assert.equal(parsed[1][1], `'=HYPERLINK("x")`);
});
