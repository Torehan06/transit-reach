/**
 * What-if transit editor: the pure part (state, URL encoding, numbers).
 *
 * The editor state is one new line (an ordered list of stations), any number of standalone stations, a mode,
 * optional speed / headway overrides and the origin used for the "within 30 minutes" figure. The numbers come
 * from the shared reach engine (packages/reach-engine) run on the shared reach dataset, with the stations and
 * the line added as a hypothetical scenario: the same code and files the Neighborhood Atlas uses, so both
 * sites print the same number for the same city.
 *
 * Nothing here touches the DOM, so the tests in tests/whatif.test.mjs run it on a synthetic grid city.
 */
import type { Hypothetical, HypotheticalLine, LineModel, ModeCode, ReachCity } from '../packages/reach-engine/src/index';
import { FALLBACK_MODELS } from '../packages/reach-engine/src/index';

export type LonLat = [number, number];

/** A station of the editor: a position, or an existing station of the dataset when `station` is set (an interchange). */
export interface EditorStation {
  lon: number;
  lat: number;
  station?: number;
}

export interface WhatIfState {
  mode: ModeCode;
  /** Overrides of the dataset's model for the mode; null = use the model. */
  headwayMin: number | null;
  speedKmh: number | null;
  line: EditorStation[];
  extras: EditorStation[];
  /** Start point of the "within 30 minutes" figure; null = first station of the line. */
  origin: LonLat | null;
}

export const WALK_M = 800;
export const REACH_MINUTES = 30;
export const MAX_LINE_STATIONS = 60;
export const MAX_EXTRA_STATIONS = 30;
/** A tap this close to an existing station of the dataset reuses it (an interchange). */
export const INTERCHANGE_M = 60;
export const ALL_MODES: ModeCode[] = ['m', 't', 'c', 'b', 'f', 'u'];

export function emptyState(mode: ModeCode = 'm'): WhatIfState {
  return { mode, headwayMin: null, speedKmh: null, line: [], extras: [], origin: null };
}

export function haversine(a: LonLat, b: LonLat): number {
  const R = 6371008.8;
  const rad = Math.PI / 180;
  const dLat = (b[1] - a[1]) * rad;
  const dLon = (b[0] - a[0]) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[1] * rad) * Math.cos(b[1] * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function modelFor(models: Partial<Record<ModeCode, LineModel>>, mode: ModeCode): LineModel {
  return models[mode] ?? FALLBACK_MODELS[mode];
}

// ── URL: wi=<mode>_<headway|>_<speed|>_<line>_<extras>_<origin> ─────────────────────────────────────────────
// Coordinates are delta-encoded base36 integers of lon/lat x 1e5 (about 1 m); an existing station keeps its
// own coordinates and is matched again on load, so a link needs no station ids.
const SCALE = 1e5;

function encodePoints(points: { lon: number; lat: number }[]): string {
  let px = 0;
  let py = 0;
  const nums: number[] = [];
  for (const p of points) {
    const x = Math.round(p.lon * SCALE);
    const y = Math.round(p.lat * SCALE);
    nums.push(x - px, y - py);
    px = x;
    py = y;
  }
  return nums.map((n) => n.toString(36)).join('.');
}

function decodePoints(raw: string, max: number): LonLat[] | null {
  if (raw === '') return [];
  if (!/^[-0-9a-z.]+$/.test(raw)) return null;
  const nums = raw.split('.').map((t) => parseInt(t, 36));
  if (nums.length % 2 || nums.some((n) => !Number.isFinite(n))) return null;
  const out: LonLat[] = [];
  let x = 0;
  let y = 0;
  for (let i = 0; i < nums.length && out.length < max; i += 2) {
    x += nums[i];
    y += nums[i + 1];
    const lon = x / SCALE;
    const lat = y / SCALE;
    if (Math.abs(lon) > 180 || Math.abs(lat) > 90) return null;
    out.push([lon, lat]);
  }
  return out;
}

export function encodeState(s: WhatIfState): string | null {
  if (s.line.length === 0 && s.extras.length === 0) return null;
  const num = (v: number | null) => (v === null ? '' : String(Math.round(v * 10) / 10));
  const origin = s.origin ? encodePoints([{ lon: s.origin[0], lat: s.origin[1] }]) : '';
  return [s.mode, num(s.headwayMin), num(s.speedKmh), encodePoints(s.line), encodePoints(s.extras), origin].join('_');
}

export function decodeState(raw: string): WhatIfState | null {
  const parts = raw.split('_');
  if (parts.length !== 6 || !/^[mtcbfu]$/.test(parts[0])) return null;
  const opt = (t: string): number | null | undefined => {
    if (t === '') return null;
    if (!/^\d{1,3}(\.\d)?$/.test(t)) return undefined;
    const v = Number(t);
    return v > 0 && v <= 400 ? v : undefined;
  };
  const headwayMin = opt(parts[1]);
  const speedKmh = opt(parts[2]);
  const line = decodePoints(parts[3], MAX_LINE_STATIONS);
  const extras = decodePoints(parts[4], MAX_EXTRA_STATIONS);
  const origin = decodePoints(parts[5], 1);
  if (headwayMin === undefined || speedKmh === undefined || !line || !extras || !origin) return null;
  return {
    mode: parts[0] as ModeCode,
    headwayMin,
    speedKmh,
    line: line.map(([lon, lat]) => ({ lon, lat })),
    extras: extras.map(([lon, lat]) => ({ lon, lat })),
    origin: origin[0] ?? null,
  };
}

// ── Old "Sketch a line" links (sk=) ────────────────────────────────────────────────────────────────────────
const SK_SCALE = 1e4;

/** Encode an old-style sketch (kept so the old tests and links stay meaningful). */
export function encodeSketch(vertices: LonLat[], spacing: number): string {
  let px = 0;
  let py = 0;
  const nums: number[] = [];
  for (const [lon, lat] of vertices) {
    const x = Math.round(lon * SK_SCALE);
    const y = Math.round(lat * SK_SCALE);
    nums.push(x - px, y - py);
    px = x;
    py = y;
  }
  return `${spacing}_${nums.map((n) => n.toString(36)).join('.')}`;
}

export function decodeSketch(raw: string): { vertices: LonLat[]; spacing: number } | null {
  const m = /^(400|800|1600)_([-0-9a-z.]+)$/.exec(raw);
  if (!m) return null;
  const nums = m[2].split('.').map((t) => parseInt(t, 36));
  if (nums.length < 2 || nums.length % 2 || nums.some((n) => !Number.isFinite(n))) return null;
  const vertices: LonLat[] = [];
  let x = 0;
  let y = 0;
  for (let i = 0; i < nums.length && vertices.length < 60; i += 2) {
    x += nums[i];
    y += nums[i + 1];
    vertices.push([x / SK_SCALE, y / SK_SCALE]);
  }
  return { vertices, spacing: Number(m[1]) };
}

/** Stations every `spacing` metres along a polyline, both ends included (the rule the old sketch used). */
export function stationsAlong(v: LonLat[], spacing: number): LonLat[] {
  if (v.length === 0) return [];
  if (v.length === 1) return [v[0]];
  const out: LonLat[] = [v[0]];
  let carry = 0;
  for (let i = 1; i < v.length; i++) {
    const [lon1, lat1] = v[i - 1];
    const [lon2, lat2] = v[i];
    const segLen = haversine(v[i - 1], v[i]);
    if (segLen === 0) continue;
    let d = spacing - carry;
    while (d <= segLen) {
      const t = d / segLen;
      out.push([lon1 + (lon2 - lon1) * t, lat1 + (lat2 - lat1) * t]);
      d += spacing;
    }
    carry = segLen - (d - spacing);
  }
  const last = v[v.length - 1];
  const prev = out[out.length - 1];
  if (haversine(prev, last) > spacing * 0.35) out.push(last);
  return out.slice(0, MAX_LINE_STATIONS);
}

/** An old sketch becomes a metro line with the stations the sketch placed. */
export function stateFromSketch(sk: { vertices: LonLat[]; spacing: number }): WhatIfState {
  const s = emptyState('m');
  s.line = stationsAlong(sk.vertices, sk.spacing).map(([lon, lat]) => ({ lon, lat }));
  return s;
}

// ── Numbers ────────────────────────────────────────────────────────────────────────────────────────────────
export interface Measure {
  population: number;
  areaKm2: number;
}
export interface WhatIfResult {
  walkM: number;
  walk: { before: Measure; after: Measure; totalPopulation: number };
  /** Null when the figure is not available for the city (no lines, or no origin on a street). */
  reach: null | {
    minutes: number;
    origin: LonLat;
    before: Measure;
    after: Measure;
    originOnStreet: boolean;
  };
  stationsPlaced: number;
  /** Stations that could not be attached to a street (none within 400 m) and so count for nothing. */
  stationsIgnored: number;
  line: { stops: number; lengthKm: number; rideMinutes: number; speedKmh: number; headwayMin: number; dwellSec: number; circuity: number } | null;
}

export interface Hypo {
  hypothetical: Hypothetical;
  /** Number of new (non-interchange) stations. */
  fresh: number;
}

/** Translate the editor state into the engine's hypothetical scenario. */
export function toHypothetical(s: WhatIfState): Hypo {
  const stations: NonNullable<Hypothetical['stations']> = [];
  const refs: HypotheticalLine['stops'] = [];
  for (const p of s.line) {
    if (p.station !== undefined) refs.push({ station: p.station });
    else {
      stations.push({ lon: p.lon, lat: p.lat, mode: s.mode });
      refs.push({ hypothetical: stations.length - 1 });
    }
  }
  for (const p of s.extras) {
    if (p.station === undefined) stations.push({ lon: p.lon, lat: p.lat, mode: s.mode });
  }
  const hyp: Hypothetical = { stations };
  if (refs.length >= 2) {
    const line: HypotheticalLine = { mode: s.mode, stops: refs, bidirectional: true };
    if (s.headwayMin !== null) line.headwayMin = s.headwayMin;
    if (s.speedKmh !== null) line.speedKmh = s.speedKmh;
    hyp.lines = [line];
  }
  return { hypothetical: hyp, fresh: stations.length };
}

function lineLengthM(s: WhatIfState): number {
  let d = 0;
  for (let i = 1; i < s.line.length; i++) d += haversine([s.line[i - 1].lon, s.line[i - 1].lat], [s.line[i].lon, s.line[i].lat]);
  return d;
}

/**
 * Before / after numbers. `reachAvailable` is false for a city whose dataset has no lines (no ride-time source
 * for the existing network): the 30-minute figure is then not computed at all.
 */
export function computeWhatIf(city: ReachCity, s: WhatIfState, reachAvailable: boolean): WhatIfResult {
  const { hypothetical, fresh } = toHypothetical(s);
  const base = city.coverage('all', WALK_M);
  const withNew = city.coverage('all', WALK_M, hypothetical);
  const measure = (c: { population: number; areaKm2: number }): Measure => ({ population: c.population, areaKm2: c.areaKm2 });
  const ignored = (hypothetical.stations ?? []).filter((h) => !city.snap([h.lon, h.lat])).length;

  const model = modelFor(city.models, s.mode);
  const speedKmh = s.speedKmh ?? model.speedKmh;
  const headwayMin = s.headwayMin ?? model.headwayMin;
  let line: WhatIfResult['line'] = null;
  if (s.line.length >= 2) {
    const lengthM = lineLengthM(s);
    const hops = s.line.length - 1;
    const rideSec = (lengthM * model.circuity) / (speedKmh / 3.6) + hops * model.dwellSec;
    line = { stops: s.line.length, lengthKm: lengthM / 1000, rideMinutes: rideSec / 60, speedKmh, headwayMin, dwellSec: model.dwellSec, circuity: model.circuity };
  }

  let reach: WhatIfResult['reach'] = null;
  const origin: LonLat | null = s.origin ?? (s.line[0] ? [s.line[0].lon, s.line[0].lat] : s.extras[0] ? [s.extras[0].lon, s.extras[0].lat] : null);
  if (reachAvailable && origin) {
    const opts = { minutes: [REACH_MINUTES], modes: ALL_MODES };
    const before = city.reachFrom(origin, opts);
    const after = city.reachFrom(origin, { ...opts, hypothetical });
    const b = before.thresholds[0];
    const a = after.thresholds[0];
    reach = {
      minutes: REACH_MINUTES,
      origin,
      before: measure(b),
      after: measure(a),
      originOnStreet: Number.isFinite(before.origin.snapOffsetM),
    };
  }
  return {
    walkM: WALK_M,
    walk: { before: measure(base), after: measure(withNew), totalPopulation: base.totalPopulation },
    reach,
    stationsPlaced: fresh,
    stationsIgnored: ignored,
    line,
  };
}

/** Nearest existing station within INTERCHANGE_M of a tap, or null. */
export function nearestExisting(stations: { id: number; lon: number; lat: number }[], p: LonLat): { id: number; lon: number; lat: number } | null {
  let best: { id: number; lon: number; lat: number } | null = null;
  let bd = INTERCHANGE_M;
  for (const s of stations) {
    const d = haversine(p, [s.lon, s.lat]);
    if (d <= bd) {
      bd = d;
      best = s;
    }
  }
  return best;
}

/** After decoding a link: stations at an existing station's position become interchanges again. */
export function matchInterchanges(s: WhatIfState, stations: { id: number; lon: number; lat: number }[]): WhatIfState {
  const fix = (p: EditorStation): EditorStation => {
    const e = nearestExisting(stations, [p.lon, p.lat]);
    return e ? { lon: e.lon, lat: e.lat, station: e.id } : p;
  };
  return { ...s, line: s.line.map(fix), extras: s.extras };
}

/** Index of the segment of the line nearest to `p` (insertion point is index + 1) and the distance in metres. */
export function nearestSegment(line: { lon: number; lat: number }[], p: LonLat): { index: number; metres: number } | null {
  if (line.length < 2) return null;
  const kx = Math.cos((p[1] * Math.PI) / 180) * 111195;
  const ky = 111195;
  let best: { index: number; metres: number } | null = null;
  for (let i = 0; i + 1 < line.length; i++) {
    const ax = (line[i].lon - p[0]) * kx;
    const ay = (line[i].lat - p[1]) * ky;
    const bx = (line[i + 1].lon - p[0]) * kx;
    const by = (line[i + 1].lat - p[1]) * ky;
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy;
    const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2));
    const m = Math.hypot(ax + t * dx, ay + t * dy);
    if (!best || m < best.metres) best = { index: i, metres: m };
  }
  return best;
}
