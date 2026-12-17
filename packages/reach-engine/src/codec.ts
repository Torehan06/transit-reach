/** Decoders for walk.bin (TRW1) and pop.bin (TRP1); layouts in docs/reach-data.md. */
export const COORD_SCALE = 1_000_000;
export const WEIGHT_SCALE = 1000;
export const M_PER_DEG = 111195;
const RAD = Math.PI / 180;

export interface WalkData {
  n: number;
  lon: Float64Array;
  lat: Float64Array;
  /** Undirected edges, one entry each (a <= b), metres. */
  edgeA: Int32Array;
  edgeB: Int32Array;
  edgeW: Float64Array;
}
export interface PopData {
  count: number;
  /** Graph node per cell (-1: not snapped), cells sorted by node. */
  node: Int32Array;
  snapM: Float64Array;
  pop: Float64Array;
  cellAreaKm2: number;
  totalPop: number;
}

function readVarints(bytes: Uint8Array, start: number, end: number, count: number): Float64Array {
  const out = new Float64Array(count);
  let p = start;
  for (let i = 0; i < count; i++) {
    if (p >= end) throw new Error('truncated varint stream');
    let b = bytes[p++];
    if (b < 128) { out[i] = b; continue; }
    let v = b & 127, mul = 128;
    for (;;) {
      if (p >= end) throw new Error('truncated varint stream');
      b = bytes[p++];
      v += (b & 127) * mul;
      if (b < 128) break;
      mul *= 128;
    }
    out[i] = v;
  }
  if (p !== end) throw new Error('varint stream length mismatch');
  return out;
}
const unzig = (v: number): number => (v % 2 === 1 ? -(v + 1) / 2 : v / 2);

/** Chord length in mm between quantised points; mirrors chord_mm() in pipeline/analysis_codec.py. */
export function chordMm(lonA: number, latA: number, lonB: number, latB: number): number {
  const latMid = (latA + latB) / 2 / COORD_SCALE;
  const dx = (lonB - lonA) / COORD_SCALE * Math.cos(latMid * RAD) * M_PER_DEG;
  const dy = (latB - latA) / COORD_SCALE * M_PER_DEG;
  return Math.floor(Math.hypot(dx, dy) * WEIGHT_SCALE + 0.5);
}

function container(bytes: Uint8Array, magic: string, streams: number): { header: any; parts: [number, number][] } {
  if (bytes.length < 8 || String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]) !== magic) throw new Error(`not a ${magic} file`);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const hlen = dv.getUint32(4, true);
  const header = JSON.parse(new TextDecoder().decode(bytes.subarray(8, 8 + hlen)));
  let off = 8 + hlen;
  const parts: [number, number][] = [];
  for (let i = 0; i < streams; i++) {
    const len = dv.getUint32(off, true);
    parts.push([off + 4, off + 4 + len]);
    off += 4 + len;
  }
  if (off !== bytes.length) throw new Error(`${magic}: ${bytes.length - off} trailing bytes`);
  return { header, parts };
}

export function decodeWalk(bytes: Uint8Array): WalkData {
  const { header, parts } = container(bytes, 'TRW1', 5);
  if (header.v !== 1 || header.coordScale !== COORD_SCALE || header.weightScale !== WEIGHT_SCALE) throw new Error('unsupported walk.bin');
  const n: number = header.nodes, m: number = header.edges;
  const lonQ = readVarints(bytes, parts[0][0], parts[0][1], n);
  const latQ = readVarints(bytes, parts[1][0], parts[1][1], n);
  let acc = 0;
  for (let i = 0; i < n; i++) { acc += unzig(lonQ[i]); lonQ[i] = acc; }
  acc = 0;
  for (let i = 0; i < n; i++) { acc += unzig(latQ[i]); latQ[i] = acc; }
  const da = readVarints(bytes, parts[2][0], parts[2][1], m);
  const db = readVarints(bytes, parts[3][0], parts[3][1], m);
  const dw = readVarints(bytes, parts[4][0], parts[4][1], m);
  const edgeA = new Int32Array(m), edgeB = new Int32Array(m), edgeW = new Float64Array(m);
  let a = 0;
  for (let i = 0; i < m; i++) {
    a += da[i];
    const b = a + unzig(db[i]);
    edgeA[i] = a; edgeB[i] = b;
    edgeW[i] = (unzig(dw[i]) + chordMm(lonQ[a], latQ[a], lonQ[b], latQ[b])) / WEIGHT_SCALE;
  }
  const lon = new Float64Array(n), lat = new Float64Array(n);
  for (let i = 0; i < n; i++) { lon[i] = lonQ[i] / COORD_SCALE; lat[i] = latQ[i] / COORD_SCALE; }
  return { n, lon, lat, edgeA, edgeB, edgeW };
}

export function decodePop(bytes: Uint8Array): PopData {
  const { header, parts } = container(bytes, 'TRP1', 3);
  if (header.v !== 2 || header.popEncoding !== 'float32-byte-planes') throw new Error('unsupported pop.bin');
  const c: number = header.cells;
  const dn = readVarints(bytes, parts[0][0], parts[0][1], c);
  const snap = readVarints(bytes, parts[1][0], parts[1][1], c);
  const planes = parts[2];
  if (planes[1] - planes[0] !== 4 * c) throw new Error('truncated population stream');
  const view = new DataView(new ArrayBuffer(4));
  const node = new Int32Array(c), snapM = new Float64Array(c), popOut = new Float64Array(c);
  let acc = 0;
  for (let i = 0; i < c; i++) {
    acc += dn[i];
    node[i] = acc - 1;
    snapM[i] = snap[i] / header.snapScale;
    const o = planes[0] + i;
    view.setUint8(0, bytes[o]); view.setUint8(1, bytes[o + c]); view.setUint8(2, bytes[o + 2 * c]); view.setUint8(3, bytes[o + 3 * c]);
    popOut[i] = view.getFloat32(0, true);
  }
  return { count: c, node, snapM, pop: popOut, cellAreaKm2: header.cellAreaKm2, totalPop: header.totalPop };
}
