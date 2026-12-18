import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';

register('./ts-loader.mjs', import.meta.url);
const L = await import('../src/deeplink.ts');
const table = JSON.parse(readFileSync(new URL('../src/atlas-cities.json', import.meta.url), 'utf8'));
const summary = (() => {
  try { return JSON.parse(readFileSync(new URL('../public/data/summary.json', import.meta.url), 'utf8')); } catch { return null; }
})();

const ATLAS_RAW = 'https://raw.githubusercontent.com/Torehan06/neighborhood-atlas/main/';
async function atlasFile(path) {
  try {
    const r = await fetch(ATLAS_RAW + path, { signal: AbortSignal.timeout(20000) });
    return r.ok ? await r.text() : null;
  } catch { return null; }
}

test('city table: ids map both ways and a city only Transit Reach has gets no link', () => {
  assert.equal(L.atlasSlug(table, 'new-york'), 'newyork');
  assert.equal(L.atlasSlug(table, 'washington-dc'), 'washington');
  assert.equal(L.atlasSlug(table, 'london'), 'london');
  assert.equal(L.atlasSlug(table, 'lagos'), null);
  for (const [slug, id] of Object.entries(table.map)) assert.equal(L.atlasSlug(table, id), slug);
  assert.equal(L.atlasUrl(table, 'lagos', 3.4, 6.5, { lang: 'en', mode: null }), null);
});

test('city table: every Atlas city exists in Transit Reach (when the generated summary is available)', { skip: !summary }, () => {
  for (const slug of table.atlas) {
    const id = table.map[slug] ?? slug;
    assert.ok(summary.cities[id], `${slug} -> ${id} is not a Transit Reach city`);
  }
});

test('Transit Reach -> Atlas link keeps language, mode and the point', () => {
  const u = new URL(L.atlasUrl(table, 'new-york', -73.98765432, 40.7, { lang: 'tr', mode: 'advanced' }));
  assert.equal(u.origin + u.pathname, 'https://torehan06.github.io/neighborhood-atlas/newyork/');
  assert.equal(u.searchParams.get('lang'), 'tr');
  assert.equal(u.searchParams.get('mode'), 'advanced');
  assert.deepEqual(L.parsePoint(u.searchParams.get('at')), [-73.98765, 40.7]);
  assert.equal(new URL(L.atlasUrl(table, 'london', 0, 51.5, { lang: null, mode: null }, 'u7')).hash, '#u7');
  assert.equal(new URL(L.atlasUrl(table, 'london', 0, 51.5, { lang: null, mode: null })).searchParams.has('lang'), false);
});

test('incoming deep link: parsed, validated, and written back unchanged', () => {
  const hash = 'city=london&at=-0.1276,51.5072&bb=-0.2,51.4,-0.05,51.6&nm=Some%20Ward&nb=u12&lang=de&mode=discover&from=atlas';
  const p = new URLSearchParams(hash);
  const d = L.parseDeepLink(p, (id) => id === 'london');
  assert.deepEqual(d, { city: 'london', at: [-0.1276, 51.5072], bbox: [-0.2, 51.4, -0.05, 51.6], name: 'Some Ward', unitId: 'u12' });
  assert.deepEqual(L.parsePassthrough(p), { lang: 'de', mode: 'discover' });
  const back = new URLSearchParams(L.deepLinkParams(d));
  assert.equal(back.get('at'), '-0.1276,51.5072'); assert.equal(back.get('bb'), '-0.2,51.4,-0.05,51.6');
  assert.equal(back.get('nm'), 'Some Ward'); assert.equal(back.get('nb'), 'u12'); assert.equal(back.get('from'), 'atlas');
});

test('incoming deep link: bad input is ignored, not trusted', () => {
  const known = () => true;
  assert.equal(L.parseDeepLink(new URLSearchParams('city=london&at=abc'), known), null);
  assert.equal(L.parseDeepLink(new URLSearchParams('city=london'), known), null);
  assert.equal(L.parseDeepLink(new URLSearchParams('city=nowhere&at=1,2'), () => false), null);
  assert.equal(L.parseDeepLink(new URLSearchParams('city=london&at=1,99'), known), null);
  assert.equal(L.parseDeepLink(new URLSearchParams('city=london&at=1,2&bb=5,5,1,1'), known).bbox, null);
  assert.deepEqual(L.parsePassthrough(new URLSearchParams('lang=<script>&mode=a b')), { lang: null, mode: null });
  assert.equal(L.parseDeepLink(new URLSearchParams('city=london&at=1,2&nm=' + 'x'.repeat(500)), known).name.length, 80);
});

test('the city table copy equals the Atlas source of truth (Atlas main)', async (t) => {
  const raw = await atlasFile('data/reach-cities.json');
  if (raw === null) return t.skip('Atlas main not reachable');
  assert.deepEqual(table, JSON.parse(raw), 'src/atlas-cities.json differs from data/reach-cities.json in the Atlas: copy it');
});

test('both sides agree on the link format (Atlas deeplink.js on main)', async (t) => {
  const src = await atlasFile('site/ui/deeplink.js');
  if (src === null) return t.skip('Atlas main not reachable');
  const m = { exports: {} };
  new Function('module', 'self', src)(m, undefined);
  const A = m.exports;
  // Atlas -> Transit Reach: what the Atlas builds, this side parses
  const url = A.trUrl({ reachId: 'new-york', lon: -73.9, lat: 40.7, bbox: [-74, 40.6, -73.8, 40.8], name: 'A & B', unitId: 'u1', lang: 'fr', mode: 'advanced' });
  const p = new URLSearchParams(new URL(url).hash.slice(1));
  const d = L.parseDeepLink(p, (id) => id === 'new-york');
  assert.deepEqual(d, { city: 'new-york', at: [-73.9, 40.7], bbox: [-74, 40.6, -73.8, 40.8], name: 'A & B', unitId: 'u1' });
  assert.deepEqual(L.parsePassthrough(p), { lang: 'fr', mode: 'advanced' });
  // Transit Reach -> Atlas: what this side builds, the Atlas parses
  const q = new URL(L.atlasUrl(table, 'new-york', -73.9, 40.7, { lang: 'fr', mode: 'advanced' })).searchParams;
  assert.deepEqual(A.parsePoint(q.get('at')), [-73.9, 40.7]);
  assert.equal(A.atlasUrl({ slug: 'newyork', lon: -73.9, lat: 40.7, lang: 'fr', mode: 'advanced' }), L.atlasUrl(table, 'new-york', -73.9, 40.7, { lang: 'fr', mode: 'advanced' }));
});
