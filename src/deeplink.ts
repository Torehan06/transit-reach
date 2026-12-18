/* Deep links between Transit Reach and the Neighborhood Atlas. Pure functions, no DOM (tested in tests/deeplink.test.mjs).
   In:  #city=<id>&at=<lon>,<lat>&bb=<w>,<s>,<e>,<n>&nm=<name>&nb=<atlas unit id>&lang=<xx>&mode=<m>&from=atlas   (made by the Atlas)
   Out: <Atlas>/<slug>/?at=<lon>,<lat>&lang=<xx>&mode=<m>   (the Atlas selects the neighbourhood that contains the point)
   Transit Reach itself is English only: lang and mode are carried through untouched so the Atlas opens in the visitor's language. */
export const ATLAS_BASE = 'https://torehan06.github.io/neighborhood-atlas/';

/** Shape of src/atlas-cities.json (a copy of the Atlas's data/reach-cities.json). */
export interface CityTable {
  map: Record<string, string>;
  atlas: string[];
}

export interface DeepLink {
  city: string;
  at: [number, number];
  bbox: [number, number, number, number] | null;
  name: string;
  unitId: string;
}
export interface Passthrough {
  lang: string | null;
  mode: string | null;
}

const num = (v: number): boolean => Number.isFinite(v);
const r5 = (v: number): number => Math.round(v * 1e5) / 1e5;

export function parsePoint(s: string | null): [number, number] | null {
  if (!s) return null;
  const a = s.split(',').map(Number);
  if (a.length !== 2 || !a.every(num) || Math.abs(a[0]) > 180 || Math.abs(a[1]) > 90) return null;
  return [a[0], a[1]];
}

export function parseBbox(s: string | null): [number, number, number, number] | null {
  if (!s) return null;
  const a = s.split(',').map(Number);
  if (a.length !== 4 || !a.every(num)) return null;
  const [w, so, e, n] = a;
  if (Math.abs(w) > 180 || Math.abs(e) > 180 || Math.abs(so) > 90 || Math.abs(n) > 90 || w >= e || so >= n) return null;
  return [w, so, e, n];
}

/** Language and Atlas mode ride along in the hash so a round trip keeps them. Both are validated: they end up in a link. */
export function parsePassthrough(p: URLSearchParams): Passthrough {
  const lang = p.get('lang');
  const mode = p.get('mode');
  return {
    lang: lang && /^[A-Za-z]{2,3}(-[A-Za-z]{2,4})?$/.test(lang) ? lang : null,
    mode: mode && /^[a-z]{1,12}$/.test(mode) ? mode : null,
  };
}

/** The place the Atlas sent us to, or null. `known` says whether the city exists here. */
export function parseDeepLink(p: URLSearchParams, known: (id: string) => boolean): DeepLink | null {
  const city = p.get('city');
  const at = parsePoint(p.get('at'));
  if (!city || !at || !known(city)) return null;
  return { city, at, bbox: parseBbox(p.get('bb')), name: (p.get('nm') ?? '').slice(0, 80), unitId: (p.get('nb') ?? '').slice(0, 60) };
}

/** Hash parameters that carry a deep link, for syncHashState. */
export function deepLinkParams(d: DeepLink): Record<string, string> {
  const out: Record<string, string> = { at: `${r5(d.at[0])},${r5(d.at[1])}`, from: 'atlas' };
  if (d.bbox) out.bb = d.bbox.map(r5).join(',');
  if (d.name) out.nm = d.name;
  if (d.unitId) out.nb = d.unitId;
  return out;
}

/** Atlas slug of a Transit Reach city, or null when the Atlas has no page for it (then no link is shown). */
export function atlasSlug(cities: CityTable, id: string): string | null {
  const slug = Object.keys(cities.map).find((k) => cities.map[k] === id) ?? id;
  return cities.atlas.includes(slug) ? slug : null;
}

/** Atlas link to a point in a city, or null. Without a point nothing is invented: the city page itself is not offered. */
export function atlasUrl(cities: CityTable, cityId: string, lon: number, lat: number, pt: Passthrough, unitId = ''): string | null {
  const slug = atlasSlug(cities, cityId);
  if (!slug || !num(lon) || !num(lat)) return null;
  const q = new URLSearchParams();
  q.set('at', `${r5(lon)},${r5(lat)}`);
  if (pt.lang) q.set('lang', pt.lang);
  if (pt.mode) q.set('mode', pt.mode);
  return `${ATLAS_BASE}${slug}/?${q.toString()}${unitId ? '#' + encodeURIComponent(unitId) : ''}`;
}

/** Atlas URL for the current city and place, or null when the Atlas has no page for the city. */
export function atlasHref(cities: CityTable, cityId: string, place: { lon: number; lat: number; unitId?: string } | null, pt: Passthrough): string | null {
  if (!atlasSlug(cities, cityId)) return null;
  if (!place) {
    const slug = atlasSlug(cities, cityId)!;
    const q = new URLSearchParams();
    if (pt.lang) q.set('lang', pt.lang);
    if (pt.mode) q.set('mode', pt.mode);
    return `${ATLAS_BASE}${slug}/${q.toString() ? '?' + q.toString() : ''}`;
  }
  return atlasUrl(cities, cityId, place.lon, place.lat, pt, place.unitId ?? '');
}
