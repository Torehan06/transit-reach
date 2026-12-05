import type { ModeCode } from './types';

export interface AnalysisData {
  version: 1;
  nodes: [number, number][];
  edges: [number, number, number][];
  cells: [number, number, number, number][];
  stations: [number, ModeCode, [number, number][]][];
  districts: { name: string; geometry: GeoJSON.Geometry | null }[];
  boundary: string;
  stationFingerprint: string;
  districtsAvailable: boolean;
  districtSource?: string | null;
  districtPopulationAssignedFraction?: number;
  /** Set by loaders: 1 or 2, the on-disk bundle format this data was decoded from. */
  formatVersion?: 1 | 2;
  districtUnavailableReason?: string;
  provenance?: Record<string, unknown>;
}
export type Link = [number, number, number];

const adjacencyCache = new WeakMap<AnalysisData, [number, number][][]>();

/** Undirected graph, with a heap so the result does not depend on map tiles or viewport. */
export function distances(data: AnalysisData, seeds: [number, number][], extra: Link[] = []): Float64Array {
  let adjacency = adjacencyCache.get(data);
  if (!adjacency) {
  adjacency = Array.from({ length: data.nodes.length }, () => []);
  for (const [a, b, w] of data.edges) {
    if (adjacency[a] && adjacency[b] && Number.isFinite(w) && w >= 0) {
      adjacency[a].push([b, w]); adjacency[b].push([a, w]);
    }
  }
  adjacencyCache.set(data, adjacency);
  }
  // Links may reference virtual nodes (indices >= nodes.length) used for sketched points on edges.
  let total = data.nodes.length;
  for (const [a, b] of extra) total = Math.max(total, a + 1, b + 1);
  const additional = new Map<number, [number, number][]>();
  for (const [a, b, w] of extra) if (a >= 0 && b >= 0 && Number.isFinite(w) && w >= 0) { (additional.get(a) ?? (additional.set(a, []), additional.get(a)!)).push([b, w]); (additional.get(b) ?? (additional.set(b, []), additional.get(b)!)).push([a, w]); }
  const out = new Float64Array(total).fill(Infinity);
  const heap: [number, number][] = [];
  function push(item: [number, number]): void {
    let i = heap.length; heap.push(item);
    while (i > 0) { const p = (i - 1) >> 1; if (heap[p][0] <= item[0]) break; heap[i] = heap[p]; i = p; }
    heap[i] = item;
  }
  function pop(): [number, number] {
    const first = heap[0], last = heap.pop()!;
    if (heap.length) { let i = 0; while (true) { let c = i * 2 + 1; if (c >= heap.length) break; if (c + 1 < heap.length && heap[c + 1][0] < heap[c][0]) c++; if (heap[c][0] >= last[0]) break; heap[i] = heap[c]; i = c; } heap[i] = last; }
    return first;
  }
  for (const [n, d] of seeds) if (n >= 0 && n < out.length && d >= 0 && d < out[n]) { out[n] = d; push([d, n]); }
  while (heap.length) { const [d, n] = pop(); if (d !== out[n]) continue; for (const neighbors of [adjacency[n] ?? [], additional.get(n) ?? []]) for (const [next, w] of neighbors) { const v = d + w; if (v < out[next]) { out[next] = v; push([v, next]); } } }
  return out;
}
export function stationSeeds(data: AnalysisData, modes: Set<ModeCode>, excluded?: number): [number, number][] {
  return data.stations.filter(([id, mode]) => id !== excluded && modes.has(mode)).flatMap((s) => s[2]);
}
export function cellCovered(cell: AnalysisData['cells'][number], dist: Float64Array, threshold: number): boolean {
  return cell[0] >= 0 && dist[cell[0]] + cell[1] <= threshold;
}
export function nearestNode(data: AnalysisData, point: [number, number]): [number, number] {
  let best = -1, metres = Infinity;
  const cos = Math.cos(point[1] * Math.PI / 180);
  data.nodes.forEach(([lon, lat], i) => { const d = Math.hypot((lon - point[0]) * cos, lat - point[1]) * 111_195; if (d < metres) { best = i; metres = d; } });
  return [best, metres];
}
export interface EdgeSnap { a: number; b: number; t: number; offsetM: number }
interface SnapIndex { lon0: number; lat0: number; kx: number; x: Float64Array; y: Float64Array; cell: number; grid: Map<number, number[]>; edges: [number, number, number][] }
const snapCache = new WeakMap<AnalysisData, SnapIndex>();
const M_PER_DEG = 111_195, SNAP_MAX_M = 500;
function snapIndex(data: AnalysisData): SnapIndex {
  let idx = snapCache.get(data); if (idx) return idx;
  const n = data.nodes.length;
  let minLon = Infinity, maxLon = -Infinity, minLat = Infinity, maxLat = -Infinity;
  for (const [lon, lat] of data.nodes) { if (lon < minLon) minLon = lon; if (lon > maxLon) maxLon = lon; if (lat < minLat) minLat = lat; if (lat > maxLat) maxLat = lat; }
  const lon0 = n ? (minLon + maxLon) / 2 : 0, lat0 = n ? (minLat + maxLat) / 2 : 0, kx = Math.cos(lat0 * Math.PI / 180) * M_PER_DEG;
  const x = new Float64Array(n), y = new Float64Array(n);
  for (let i = 0; i < n; i++) { x[i] = (data.nodes[i][0] - lon0) * kx; y[i] = (data.nodes[i][1] - lat0) * M_PER_DEG; }
  const cell = SNAP_MAX_M, grid = new Map<number, number[]>();
  const key = (cx: number, cy: number) => cx * 1_000_003 + cy;
  const edges = data.edges;
  for (let e = 0; e < edges.length; e++) {
    const [a, b, w] = edges[e]; if (!(a >= 0 && b >= 0 && a < n && b < n) || !Number.isFinite(w) || w < 0) continue;
    const x0 = Math.floor(Math.min(x[a], x[b]) / cell), x1 = Math.floor(Math.max(x[a], x[b]) / cell);
    const y0 = Math.floor(Math.min(y[a], y[b]) / cell), y1 = Math.floor(Math.max(y[a], y[b]) / cell);
    for (let cx = x0; cx <= x1; cx++) for (let cy = y0; cy <= y1; cy++) { const k = key(cx, cy); const l = grid.get(k); if (l) l.push(e); else grid.set(k, [e]); }
  }
  idx = { lon0, lat0, kx, x, y, cell, grid, edges }; snapCache.set(data, idx); return idx;
}
/** Nearest point on any edge chord (local equirectangular metres); null if none within 500 m. t is the fraction a to b along the chord. */
export function snapToEdge(data: AnalysisData, point: [number, number]): EdgeSnap | null {
  const idx = snapIndex(data); const px = (point[0] - idx.lon0) * idx.kx, py = (point[1] - idx.lat0) * M_PER_DEG;
  const cx = Math.floor(px / idx.cell), cy = Math.floor(py / idx.cell);
  let best: EdgeSnap | null = null, bestE = -1, bestD2 = SNAP_MAX_M * SNAP_MAX_M;
  const { x, y } = idx;
  for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) {
    const list = idx.grid.get((cx + i) * 1_000_003 + (cy + j)); if (!list) continue;
    for (const e of list) {
      const a = idx.edges[e][0], b = idx.edges[e][1];
      const dx = x[b] - x[a], dy = y[b] - y[a], len2 = dx * dx + dy * dy;
      let t = len2 > 0 ? ((px - x[a]) * dx + (py - y[a]) * dy) / len2 : 0; t = t < 0 ? 0 : t > 1 ? 1 : t;
      const ex = px - (x[a] + dx * t), ey = py - (y[a] + dy * t), d2 = ex * ex + ey * ey;
      if (d2 <= bestD2 && (!best || d2 < bestD2)) { bestD2 = d2; bestE = e; best = { a, b, t, offsetM: 0 }; }
    }
  }
  if (best) { best.offsetM = Math.sqrt(bestD2); snapWeights.set(best, idx.edges[bestE][2]); }
  return best;
}
/** Position (lon, lat) of a snap on its edge chord. */
export function snapPosition(data: AnalysisData, s: EdgeSnap): [number, number] {
  const p = data.nodes[s.a], q = data.nodes[s.b]; return [p[0] + (q[0] - p[0]) * s.t, p[1] + (q[1] - p[1]) * s.t];
}
const snapWeights = new WeakMap<EdgeSnap, number>();
function edgeWeight(data: AnalysisData, s: EdgeSnap): number {
  const known = snapWeights.get(s); if (known !== undefined) return known;
  const idx = snapIndex(data);
  for (const [a, b, w] of idx.edges) if ((a === s.a && b === s.b) || (a === s.b && b === s.a)) return w;
  // unreachable for snaps produced by snapToEdge (weight recorded there)
  return 0;
}
/** Two seeds for a snapped station: both ends of its edge, offset along the network length. */
export function snapSeeds(data: AnalysisData, s: EdgeSnap, w: number = edgeWeight(data, s)): [number, number][] {
  return [[s.a, s.offsetM + s.t * w], [s.b, s.offsetM + (1 - s.t) * w]];
}
/** Links joining virtual node v to its edge ends. */
export function snapLinks(s: EdgeSnap, v: number, w: number): Link[] { return [[v, s.a, s.t * w], [v, s.b, (1 - s.t) * w]]; }
/** Straight-line metres between two snaps. */
export function snapDistance(data: AnalysisData, a: EdgeSnap, b: EdgeSnap): number {
  const idx = snapIndex(data), p = snapPosition(data, a), q = snapPosition(data, b);
  return Math.hypot((p[0] - q[0]) * idx.kx, (p[1] - q[1]) * M_PER_DEG);
}
/** Pedestrian shortcut between two snapped points, as extra links using virtual nodes n and n+1. */
export function shortcutLinks(data: AnalysisData, a: EdgeSnap, b: EdgeSnap): Link[] {
  const n = data.nodes.length;
  return [...snapLinks(a, n, edgeWeight(data, a)), ...snapLinks(b, n + 1, edgeWeight(data, b)), [n, n + 1, snapDistance(data, a, b)]];
}
/** Return only reachable portions of each edge, clipped at the distance threshold. */
export function reachableEdges(data: AnalysisData, dist: Float64Array, threshold: number): GeoJSON.FeatureCollection {
  const features: GeoJSON.Feature[] = [];
  for (const [a, b, w] of data.edges) {
    const x = data.nodes[a], y = data.nodes[b]; if (!x || !y || w <= 0) continue;
    const left = Math.max(0, Math.min(1, (threshold - dist[a]) / w));
    const right = Math.max(0, Math.min(1, (threshold - dist[b]) / w));
    const point = (t: number) => [x[0] + (y[0] - x[0]) * t, x[1] + (y[1] - x[1]) * t];
    const add = (start: number, end: number) => { if (end > start) features.push({ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: [point(start), point(end)] } }); };
    if (left + right >= 1) add(0, 1); else { add(0, left); add(1 - right, 1); }
  }
  return { type: 'FeatureCollection', features };
}

/** Reproduce the baseline router's mode-specific virtual station connections. */
export function modeDistances(data: AnalysisData, modes: Set<ModeCode>, excluded?: number, extra: Link[] = [], onlyStation?: number, qualifying?: Set<number>): Float64Array {
  const combined = new Float64Array(data.nodes.length).fill(Infinity);  // virtual nodes are not reported
  for (const mode of modes) {
    const stations = data.stations.filter(s => s[1] === mode && s[0] !== excluded);
    const links: Link[] = [...extra];
    for (const [, , connectors] of stations) {
      for (let i = 0; i < connectors.length; i++) for (let j = i + 1; j < connectors.length; j++) links.push([connectors[i][0], connectors[j][0], connectors[i][1] + connectors[j][1]]);
    }
    const seeds = stations.filter(s => (onlyStation === undefined || s[0] === onlyStation) && (!qualifying || qualifying.has(s[0]))).flatMap(s => s[2]);
    const result = distances(data, seeds, links);
    for (let i = 0; i < combined.length; i++) if (result[i] < combined[i]) combined[i] = result[i];
  }
  return combined;
}

/** Population is counted once per source cell even when several stations overlap. */
export function proposalMetrics(data: AnalysisData, baseline: Float64Array, proposed: Float64Array, threshold: number, stationCount: number): { gain: number; percentagePoints: number; perStation: number } {
  let gain = 0, total = 0;
  for (const cell of data.cells) {
    total += cell[2];
    if (!cellCovered(cell, baseline, threshold) && cellCovered(cell, proposed, threshold)) gain += cell[2];
  }
  return { gain, percentagePoints: total ? 100 * gain / total : 0, perStation: stationCount ? gain / stationCount : 0 };
}
export function shortcutMetrics(data: AnalysisData, baseline: Float64Array, improved: Float64Array, threshold: number): { gain: number; improvedResidents: number; meanSavingM: number; personMinutesSaved: number } {
  let gain = 0, improvedResidents = 0, saving = 0;
  for (const cell of data.cells) {
    if (cell[0] < 0) continue;
    const before = baseline[cell[0]] + cell[1], after = improved[cell[0]] + cell[1];
    if (Number.isFinite(before) && Number.isFinite(after) && after < before - 0.01) { improvedResidents += cell[2]; saving += (before - after) * cell[2]; }
    if (before > threshold && after <= threshold) gain += cell[2];
  }
  return { gain, improvedResidents, meanSavingM: improvedResidents ? saving / improvedResidents : 0, personMinutesSaved: saving / (5000 / 60) };
}
