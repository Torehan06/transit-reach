import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';

register('./ts-loader.mjs', import.meta.url);
const L = await import('../src/deeplink.ts');
const { continentOf: tsContinentOf } = await import('../src/regions.ts');
const table = JSON.parse(readFileSync(new URL('../src/atlas-cities.json', import.meta.url), 'utf8'));
await import('../src/shared/brand/brand.js'); // browser-style module: sets globalThis.Brand
const Brand = globalThis.Brand;
const summary = (() => { try { return JSON.parse(readFileSync(new URL('../public/data/summary.json', import.meta.url), 'utf8')); } catch { return null; } })();

const ATLAS_RAW = 'https://raw.githubusercontent.com/Torehan06/neighborhood-atlas/main/site/shared/brand/v1/';
async function atlasFile(name) {
  try { const r = await fetch(ATLAS_RAW + name, { signal: AbortSignal.timeout(20000) }); return r.ok ? await r.text() : null; } catch { return null; }
}

for (const [local, remote] of [['brand.js', 'brand.js'], ['brand.css', 'brand.css']]) {
  test(`shared ${local} is a byte-for-byte copy of the Atlas's published v1`, async (t) => {
    const theirs = await atlasFile(remote);
    if (theirs === null) return t.skip('Atlas main not reachable');
    assert.equal(readFileSync(new URL(`../src/shared/brand/${local}`, import.meta.url), 'utf8'), theirs, `copy ${local} from site/shared/brand/v1 of the Atlas`);
  });
}

test('continent grouping equals the rule Transit Reach used before (src/regions.ts) for every city', { skip: !summary }, () => {
  for (const c of Object.values(summary.cities)) assert.equal(Brand.continentOf(c), tsContinentOf(c), `${c.id} (${c.country})`);
});

test('the Atlas link: for the place, for the city only, and none for a city the Atlas lacks', () => {
  const pt = { lang: 'de', mode: 'advanced' };
  const u = new URL(L.atlasHref(table, 'amsterdam', { lon: 4.9, lat: 52.37 }, pt));
  assert.equal(u.pathname, '/neighborhood-atlas/amsterdam/'); assert.equal(u.searchParams.get('lang'), 'de'); assert.equal(u.searchParams.get('mode'), 'advanced'); assert.ok(u.searchParams.get('at'));
  assert.equal(new URL(L.atlasHref(table, 'amsterdam', { lon: 4.9, lat: 52.37, unitId: 'u9' }, pt)).hash, '#u9');
  const c = new URL(L.atlasHref(table, 'new-york', null, pt));
  assert.equal(c.pathname, '/neighborhood-atlas/newyork/'); assert.equal(c.searchParams.has('at'), false); assert.equal(c.searchParams.get('lang'), 'de');
  assert.equal(L.atlasHref(table, 'lagos', { lon: 3.4, lat: 6.5 }, pt), null);
  assert.equal(L.atlasHref(table, 'lagos', null, pt), null);
});
