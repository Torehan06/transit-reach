import { decodePop, decodeWalk, M_PER_DEG, type PopData, type WalkData } from './codec';
import { MinHeap } from './heap';
import {
  DEFAULT_MINUTES, DEFAULT_TRANSFER_PENALTY_MIN, DEFAULT_WAIT_FACTOR, DEFAULT_WALK_SPEED, SNAP_MAX_M,
  type CoverageResult, type Hypothetical, type Line, type LineModel, type LinesFile, type ModeCode, type Point,
  type ReachOptions, type ReachResult, type Station, type StationSelector, type StationsFile, type WalkOptions,
} from './types';

/** Model used for hypothetical lines when the dataset has none for a mode (same numbers as the builder's defaults). */
export const FALLBACK_MODELS: Record<ModeCode, LineModel> = {
  m: { speedKmh: 33, circuity: 1.15, dwellSec: 30, headwayMin: 5 },
  t: { speedKmh: 20, circuity: 1.15, dwellSec: 20, headwayMin: 8 },
  c: { speedKmh: 45, circuity: 1.15, dwellSec: 45, headwayMin: 15 },
  b: { speedKmh: 22, circuity: 1.15, dwellSec: 25, headwayMin: 8 },
  f: { speedKmh: 18, circuity: 1.15, dwellSec: 120, headwayMin: 30 },
  u: { speedKmh: 12, circuity: 1.15, dwellSec: 30, headwayMin: 10 },
};

export interface CityFiles {
  id: string;
  stations: StationsFile;
  lines: LinesFile;
  walk: Uint8Array;
  pop: Uint8Array;
}

/** A point snapped onto the nearest walk-graph edge (chord). */
export interface EdgeSnap {
  a: number;
  b: number;
  /** Position along the chord from a (0) to b (1). */
  t: number;
  /** Straight-line metres from the input point to the chord. */
  offsetM: number;
  /** Network length of the edge in metres. */
  edgeM: number;
}

interface ActiveLine {
  /** Combined station indices (base stations first, hypothetical after). */
  stops: Int32Array;
  rideSec: Float64Array;
  waitSec: number;
  base: number; // first vertex index within the line-stop vertex range
}

const CELL_M = 200;

export class ReachCity {
  readonly id: string;
  readonly stations: Station[];
  readonly lines: Line[];
  readonly models: Partial<Record<ModeCode, LineModel>>;
  readonly nodeCount: number;
  readonly cellCount: number;
  readonly totalPopulation: number;
  readonly totalAreaKm2: number;
  /** Node coordinates (degrees). */
  readonly lon: Float64Array;
  readonly lat: Float64Array;
  private readonly rowPtr: Int32Array;
  private readonly col: Int32Array;
  private readonly wt: Float64Array;
  private readonly edgeA: Int32Array;
  private readonly edgeB: Int32Array;
  private readonly edgeW: Float64Array;
  private readonly pop: PopData;
  private readonly idToIndex = new Map<number, number>();
  private lon0 = 0;
  private lat0 = 0;
  private kx = 1;
  private X!: Float64Array;
  private Y!: Float64Array;
  private grid: { w: number; h: number; minX: number; minY: number; start: Int32Array; items: Int32Array } | null = null;

  constructor(files: CityFiles) {
    const walk: WalkData = decodeWalk(files.walk);
    this.pop = decodePop(files.pop);
    this.id = files.stations.city || files.id;
    this.nodeCount = walk.n;
    this.lon = walk.lon;
    this.lat = walk.lat;
    this.edgeA = walk.edgeA; this.edgeB = walk.edgeB; this.edgeW = walk.edgeW;
    const n = walk.n, m = walk.edgeA.length;
    const deg = new Int32Array(n + 1);
    for (let i = 0; i < m; i++) { deg[walk.edgeA[i] + 1]++; deg[walk.edgeB[i] + 1]++; }
    for (let i = 0; i < n; i++) deg[i + 1] += deg[i];
    this.rowPtr = deg;
    const fill = deg.slice(0, n);
    this.col = new Int32Array(2 * m);
    this.wt = new Float64Array(2 * m);
    for (let i = 0; i < m; i++) {
      const a = walk.edgeA[i], b = walk.edgeB[i], w = walk.edgeW[i];
      let p = fill[a]++; this.col[p] = b; this.wt[p] = w;
      p = fill[b]++; this.col[p] = a; this.wt[p] = w;
    }
    this.stations = files.stations.stations.map(([id, name, mode, lat, lon, inside, connectors]) => ({
      id, name, mode, lat, lon, inside: inside === 1, connectors,
    }));
    this.stations.forEach((s, i) => this.idToIndex.set(s.id, i));
    this.models = files.lines.models;
    this.lines = files.lines.lines.map(l => ({
      id: l.id, mode: l.mode, ref: l.ref, name: l.name, stops: l.stops, rideSec: l.rideSec,
      headwayMin: l.headwayMin, src: l.src,
    }));
    this.cellCount = this.pop.count;
    this.totalPopulation = this.pop.totalPop;
    this.totalAreaKm2 = this.pop.count * this.pop.cellAreaKm2;
    if (n > 0) {
      let minLon = Infinity, maxLon = -Infinity, minLat = Infinity, maxLat = -Infinity;
      for (let i = 0; i < n; i++) {
        if (walk.lon[i] < minLon) minLon = walk.lon[i]; if (walk.lon[i] > maxLon) maxLon = walk.lon[i];
        if (walk.lat[i] < minLat) minLat = walk.lat[i]; if (walk.lat[i] > maxLat) maxLat = walk.lat[i];
      }
      this.lon0 = (minLon + maxLon) / 2; this.lat0 = (minLat + maxLat) / 2;
    }
    this.kx = Math.cos(this.lat0 * Math.PI / 180) * M_PER_DEG;
    this.X = new Float64Array(n); this.Y = new Float64Array(n);
    for (let i = 0; i < n; i++) { this.X[i] = (walk.lon[i] - this.lon0) * this.kx; this.Y[i] = (walk.lat[i] - this.lat0) * M_PER_DEG; }
  }

  // ── snapping ────────────────────────────────────────────────────────────────
  private buildGrid(): NonNullable<ReachCity['grid']> {
    const m = this.edgeA.length;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (let i = 0; i < this.nodeCount; i++) {
      if (this.X[i] < minX) minX = this.X[i]; if (this.X[i] > maxX) maxX = this.X[i];
      if (this.Y[i] < minY) minY = this.Y[i]; if (this.Y[i] > maxY) maxY = this.Y[i];
    }
    if (!isFinite(minX)) { minX = minY = 0; maxX = maxY = 1; }
    const w = Math.floor((maxX - minX) / CELL_M) + 1, h = Math.floor((maxY - minY) / CELL_M) + 1;
    const count = new Int32Array(w * h + 1);
    const span = (e: number): [number, number, number, number] => {
      const a = this.edgeA[e], b = this.edgeB[e];
      return [
        Math.floor((Math.min(this.X[a], this.X[b]) - minX) / CELL_M), Math.floor((Math.max(this.X[a], this.X[b]) - minX) / CELL_M),
        Math.floor((Math.min(this.Y[a], this.Y[b]) - minY) / CELL_M), Math.floor((Math.max(this.Y[a], this.Y[b]) - minY) / CELL_M),
      ];
    };
    for (let e = 0; e < m; e++) { const [x0, x1, y0, y1] = span(e); for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) count[y * w + x + 1]++; }
    for (let i = 0; i < w * h; i++) count[i + 1] += count[i];
    const items = new Int32Array(count[w * h]);
    const fill = count.slice(0, w * h);
    for (let e = 0; e < m; e++) { const [x0, x1, y0, y1] = span(e); for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) items[fill[y * w + x]++] = e; }
    return { w, h, minX, minY, start: count, items };
  }

  /** Snap a [lon, lat] to the nearest street segment within `maxM` metres (default 400); null when none. */
  snap(point: Point, maxM: number = SNAP_MAX_M): EdgeSnap | null {
    if (this.edgeA.length === 0) return null;
    const g = this.grid ?? (this.grid = this.buildGrid());
    const px = (point[0] - this.lon0) * this.kx, py = (point[1] - this.lat0) * M_PER_DEG;
    const cx = Math.floor((px - g.minX) / CELL_M), cy = Math.floor((py - g.minY) / CELL_M);
    const r = Math.ceil(maxM / CELL_M);
    let best = -1, bestD2 = maxM * maxM, bestT = 0;
    for (let y = Math.max(0, cy - r); y <= Math.min(g.h - 1, cy + r); y++) {
      for (let x = Math.max(0, cx - r); x <= Math.min(g.w - 1, cx + r); x++) {
        const cell = y * g.w + x;
        for (let k = g.start[cell]; k < g.start[cell + 1]; k++) {
          const e = g.items[k], a = this.edgeA[e], b = this.edgeB[e];
          const dx = this.X[b] - this.X[a], dy = this.Y[b] - this.Y[a], len2 = dx * dx + dy * dy;
          let t = len2 > 0 ? ((px - this.X[a]) * dx + (py - this.Y[a]) * dy) / len2 : 0;
          t = t < 0 ? 0 : t > 1 ? 1 : t;
          const ex = px - (this.X[a] + dx * t), ey = py - (this.Y[a] + dy * t), d2 = ex * ex + ey * ey;
          // ties: lowest edge index, so results do not depend on grid traversal order
          if (d2 < bestD2 || (d2 === bestD2 && best >= 0 && e < best)) { bestD2 = d2; best = e; bestT = t; }
        }
      }
    }
    if (best < 0) return null;
    return { a: this.edgeA[best], b: this.edgeB[best], t: bestT, offsetM: Math.sqrt(bestD2), edgeM: this.edgeW[best] };
  }

  private seedsOf(s: EdgeSnap): [number, number][] {
    return [[s.a, s.offsetM + s.t * s.edgeM], [s.b, s.offsetM + (1 - s.t) * s.edgeM]];
  }

  // ── station sets ────────────────────────────────────────────────────────────
  /** Station indices selected by `sel`, minus `removed` ids. */
  private select(sel: StationSelector, removed?: Set<number>): number[] {
    const out: number[] = [];
    const modes = sel !== 'all' && 'modes' in sel ? new Set(sel.modes) : null;
    const ids = sel !== 'all' && 'ids' in sel ? new Set(sel.ids) : null;
    for (let i = 0; i < this.stations.length; i++) {
      const s = this.stations[i];
      if (removed?.has(s.id)) continue;
      if (modes && !modes.has(s.mode)) continue;
      if (ids && !ids.has(s.id)) continue;
      out.push(i);
    }
    return out;
  }

  /** Connectors of a hypothetical station: both ends of its snapped edge, or none when no street is within 400 m. */
  private hypotheticalConnectors(lon: number, lat: number): [number, number][] {
    const s = this.snap([lon, lat]);
    return s ? this.seedsOf(s) : [];
  }

  // ── walking ─────────────────────────────────────────────────────────────────
  /**
   * Multi-source Dijkstra on the walk graph. Each source is a [lon, lat] snapped to the nearest street
   * segment; the result is the network distance in metres to every node (Infinity when unreachable or
   * beyond `maxMetres`), including the straight-line walk from the point to the street.
   * Points that cannot be snapped (no street within 400 m) are ignored.
   */
  walkFrom(points: Point[], opts: WalkOptions = {}): Float64Array {
    const seeds: [number, number][] = [];
    for (const p of points) { const s = this.snap(p); if (s) seeds.push(...this.seedsOf(s)); }
    return this.dijkstraMetres(seeds, opts.maxMetres ?? Infinity);
  }

  private dijkstraMetres(seeds: [number, number][], max: number): Float64Array {
    const n = this.nodeCount, dist = new Float64Array(n).fill(Infinity);
    if (n === 0) return dist;
    const heap = new MinHeap(n);
    for (const [node, d] of seeds) if (d <= max && d < dist[node]) { dist[node] = d; heap.pushOrDecrease(node, d); }
    while (heap.size > 0) {
      const u = heap.pop(), du = heap.lastKey;
      for (let k = this.rowPtr[u]; k < this.rowPtr[u + 1]; k++) {
        const v = this.col[k], nd = du + this.wt[k];
        if (nd <= max && nd < dist[v]) { dist[v] = nd; heap.pushOrDecrease(v, nd); }
      }
    }
    return dist;
  }

  /**
   * Residents and land area within `metres` (default 800) of the selected stations along the street network.
   * A cell counts when its snap distance plus the network distance from the nearest selected station is at
   * most `metres`. Same definition as Transit Reach's published coverage.
   * Hypothetical stations are added (for `'all'`, `{modes}` when their mode is listed, and always for `{ids}`);
   * `removeStations` drops stations by id.
   */
  coverage(selector: StationSelector = 'all', metres = 800, hypothetical?: Hypothetical): CoverageResult {
    const removed = new Set(hypothetical?.removeStations ?? []);
    const seeds: [number, number][] = [];
    for (const i of this.select(selector, removed)) for (const [node, m] of this.stations[i].connectors) seeds.push([node, m]);
    for (const h of hypothetical?.stations ?? []) {
      const wanted = selector === 'all' || 'ids' in selector || selector.modes.includes(h.mode);
      if (wanted) seeds.push(...this.hypotheticalConnectors(h.lon, h.lat));
    }
    const dist = this.dijkstraMetres(seeds, metres);
    const { node, snapM, pop } = this.pop;
    let population = 0, cells = 0;
    for (let c = 0; c < this.pop.count; c++) {
      const nd = node[c];
      if (nd < 0) continue;
      if (dist[nd] + snapM[c] <= metres) { population += pop[c]; cells++; }
    }
    return this.coverageResult(population, cells);
  }

  private coverageResult(population: number, cells: number): CoverageResult {
    const area = cells * this.pop.cellAreaKm2;
    return {
      population, areaKm2: area, cells, totalPopulation: this.totalPopulation, totalAreaKm2: this.totalAreaKm2,
      populationShare: this.totalPopulation > 0 ? population / this.totalPopulation : 0,
      areaShare: this.totalAreaKm2 > 0 ? area / this.totalAreaKm2 : 0,
    };
  }

  // ── reach ───────────────────────────────────────────────────────────────────
  /**
   * What can be reached from `origin` ([lon, lat]) within the given minutes by walking and riding.
   *
   * Model (all of it, nothing hidden):
   *  - walking on the street graph at `walkSpeed` m/s, from the origin's snapped point;
   *  - boarding a line at a station after walking to it (station connectors): wait = headway x `waitFactor`;
   *  - riding: the line's `rideSec` between consecutive stops (dwell included);
   *  - leaving a vehicle: walk from the station along its connectors; transferring to another line at the
   *    same station, or boarding anywhere after having ridden, costs `transferPenaltyMin` more besides the wait;
   *  - a cell is reached when the arrival time at its snap node plus snap distance / walkSpeed is within the minutes;
   *  - the population and area are those of GHSL cells inside the city boundary only.
   */
  reachFrom(origin: Point, opts: ReachOptions = {}): ReachResult {
    const speed = opts.walkSpeed ?? DEFAULT_WALK_SPEED;
    const minutes = [...(opts.minutes ?? DEFAULT_MINUTES)].sort((a, b) => a - b);
    const maxSec = (minutes[minutes.length - 1] ?? 0) * 60;
    const penalty = (opts.transferPenaltyMin ?? DEFAULT_TRANSFER_PENALTY_MIN) * 60;
    const waitFactor = opts.waitFactor ?? DEFAULT_WAIT_FACTOR;
    const n = this.nodeCount;
    const snap = this.snap(origin);
    const seconds = new Float32Array(n).fill(Infinity);
    const emptyThresholds = () => minutes.map(m => ({ minutes: m, population: 0, areaKm2: 0, cells: 0, nodes: new Uint32Array(0) }));
    if (!snap) return { origin: { lon: origin[0], lat: origin[1], snapOffsetM: Infinity }, thresholds: emptyThresholds(), seconds };

    const net = this.activeNetwork(opts, waitFactor);
    const LV = net.vertexLine.length;
    const total = 2 * n + LV;
    const dist = new Float64Array(total).fill(Infinity);
    const heap = new MinHeap(total);
    const relax = (v: number, t: number) => { if (t <= maxSec && t < dist[v]) { dist[v] = t; heap.pushOrDecrease(v, t); } };
    for (const [node, d] of this.seedsOf(snap)) relax(node, d / speed);

    const { rowStart, itemSt, itemM, lvStart, lvItems, vertexLine, vertexIdx, lines, connOf, closed } = net;
    while (heap.size > 0) {
      const u = heap.pop(), t = heap.lastKey;
      if (u < 2 * n) {
        const layerT = u >= n, node = layerT ? u - n : u, off = layerT ? n : 0;
        for (let k = this.rowPtr[node]; k < this.rowPtr[node + 1]; k++) relax(off + this.col[k], t + this.wt[k] / speed);
        // board at a station reachable from this node
        for (let k = rowStart[node]; k < rowStart[node + 1]; k++) {
          const st = itemSt[k], m = itemM[k];
          const arrive = t + m / speed + (layerT ? penalty : 0);
          for (let q = lvStart[st]; q < lvStart[st + 1]; q++) {
            const v = lvItems[q], li = vertexLine[v];
            const line = lines[li];
            if (vertexIdx[v] >= line.stops.length - 1) continue; // nothing to ride after the last stop
            relax(2 * n + v, arrive + line.waitSec);
          }
        }
      } else {
        const v = u - 2 * n, li = vertexLine[v], line = lines[li], j = vertexIdx[v];
        if (j + 1 < line.stops.length) relax(u + 1, t + line.rideSec[j]);
        const st = line.stops[j];
        if (closed.has(st)) continue;
        for (const [c, m] of connOf(st)) relax(n + c, t + m / speed);
        for (let q = lvStart[st]; q < lvStart[st + 1]; q++) {
          const v2 = lvItems[q], l2 = vertexLine[v2];
          if (l2 === li || vertexIdx[v2] >= lines[l2].stops.length - 1) continue;
          relax(2 * n + v2, t + penalty + lines[l2].waitSec);
        }
      }
    }
    for (let i = 0; i < n; i++) { const t = Math.min(dist[i], dist[n + i]); if (t <= maxSec) seconds[i] = t; }
    return { origin: { lon: origin[0], lat: origin[1], snapOffsetM: snap.offsetM }, thresholds: this.thresholdsOf(seconds, minutes, speed), seconds };
  }

  private thresholdsOf(seconds: Float32Array, minutes: number[], speed: number): ReachResult['thresholds'] {
    const cells = new Float64Array(minutes.length), popSum = new Float64Array(minutes.length);
    const { node, snapM, pop } = this.pop;
    for (let c = 0; c < this.pop.count; c++) {
      const nd = node[c];
      if (nd < 0 || seconds[nd] === Infinity) continue;
      const t = seconds[nd] + snapM[c] / speed;
      for (let k = 0; k < minutes.length; k++) if (t <= minutes[k] * 60) { cells[k]++; popSum[k] += pop[c]; }
    }
    return minutes.map((m, k) => {
      const list: number[] = [];
      for (let i = 0; i < seconds.length; i++) if (seconds[i] <= m * 60) list.push(i);
      return { minutes: m, population: popSum[k], areaKm2: cells[k] * this.pop.cellAreaKm2, cells: cells[k], nodes: Uint32Array.from(list) };
    });
  }

  /** Station/line structures for one reachFrom call: base lines of the allowed modes plus hypothetical ones. */
  private activeNetwork(opts: ReachOptions, waitFactor: number) {
    const hyp = opts.hypothetical;
    const removed = new Set(hyp?.removeStations ?? []);
    const S = this.stations.length, hs = hyp?.stations ?? [];
    const allModes = new Set<ModeCode>(this.lines.map(l => l.mode));
    for (const l of hyp?.lines ?? []) allModes.add(l.mode);
    const modes = new Set<ModeCode>(opts.modes ?? [...allModes]);
    const hypConn = hs.map(h => this.hypotheticalConnectors(h.lon, h.lat));
    const connOf = (st: number): [number, number][] => (st < S ? this.stations[st].connectors : hypConn[st - S]);
    const closed = new Set<number>();
    for (const id of removed) { const i = this.idToIndex.get(id); if (i !== undefined) closed.add(i); }

    const lines: ActiveLine[] = [];
    const vertexLineArr: number[] = [], vertexIdxArr: number[] = [];
    const add = (stops: number[], rideSec: number[], headwayMin: number) => {
      if (stops.length < 2) return;
      const base = vertexLineArr.length;
      const li = lines.length;
      lines.push({ stops: Int32Array.from(stops), rideSec: Float64Array.from(rideSec), waitSec: headwayMin * 60 * waitFactor, base });
      for (let j = 0; j < stops.length; j++) { vertexLineArr.push(li); vertexIdxArr.push(j); }
    };
    for (const line of this.lines) {
      if (!modes.has(line.mode)) continue;
      const idx = line.stops.map(id => this.idToIndex.get(id));
      if (idx.some(i => i === undefined)) continue;
      add(idx as number[], line.rideSec, line.headwayMin);
    }
    for (const hl of hyp?.lines ?? []) {
      if (!modes.has(hl.mode)) continue;
      const model = this.models[hl.mode] ?? FALLBACK_MODELS[hl.mode];
      const stops: number[] = [];
      let ok = true;
      for (const ref of hl.stops) {
        if ('station' in ref) { const i = this.idToIndex.get(ref.station); if (i === undefined) ok = false; else stops.push(i); }
        else if (ref.hypothetical >= 0 && ref.hypothetical < hs.length) stops.push(S + ref.hypothetical);
        else ok = false;
      }
      if (!ok) continue;
      const pos = (st: number): Point => (st < S ? [this.stations[st].lon, this.stations[st].lat] : [hs[st - S].lon, hs[st - S].lat]);
      const speedMs = (hl.speedKmh ?? model.speedKmh) / 3.6;
      const ride: number[] = [];
      for (let j = 0; j + 1 < stops.length; j++) {
        const p = pos(stops[j]), q = pos(stops[j + 1]);
        const d = Math.hypot((p[0] - q[0]) * Math.cos((p[1] + q[1]) / 2 * Math.PI / 180) * M_PER_DEG, (p[1] - q[1]) * M_PER_DEG);
        ride.push(Math.round(d * model.circuity / speedMs + model.dwellSec));
      }
      const head = hl.headwayMin ?? model.headwayMin;
      add(stops, ride, head);
      if (hl.bidirectional !== false) add([...stops].reverse(), [...ride].reverse(), head);
    }
    const vertexLine = Int32Array.from(vertexLineArr), vertexIdx = Int32Array.from(vertexIdxArr);

    // station -> line-stop vertices (closed stations are not boardable)
    const SS = S + hs.length;
    const lvStart = new Int32Array(SS + 1);
    for (let v = 0; v < vertexLine.length; v++) { const st = lines[vertexLine[v]].stops[vertexIdx[v]]; if (!closed.has(st)) lvStart[st + 1]++; }
    for (let i = 0; i < SS; i++) lvStart[i + 1] += lvStart[i];
    const lvItems = new Int32Array(lvStart[SS]), lvFill = lvStart.slice(0, SS);
    for (let v = 0; v < vertexLine.length; v++) { const st = lines[vertexLine[v]].stops[vertexIdx[v]]; if (!closed.has(st)) lvItems[lvFill[st]++] = v; }

    // node -> boardable stations with connector metres (CSR over nodes)
    const n = this.nodeCount;
    const rowStart = new Int32Array(n + 1);
    for (let st = 0; st < SS; st++) if (lvStart[st + 1] > lvStart[st]) for (const [c] of connOf(st)) rowStart[c + 1]++;
    for (let i = 0; i < n; i++) rowStart[i + 1] += rowStart[i];
    const itemSt = new Int32Array(rowStart[n]), itemM = new Float64Array(rowStart[n]), fill = rowStart.slice(0, n);
    for (let st = 0; st < SS; st++) if (lvStart[st + 1] > lvStart[st]) for (const [c, m] of connOf(st)) { const k = fill[c]++; itemSt[k] = st; itemM[k] = m; }
    return { rowStart, itemSt, itemM, lvStart, lvItems, vertexLine, vertexIdx, lines, connOf, closed };
  }
}

export function parseCity(files: CityFiles): ReachCity {
  return new ReachCity(files);
}
