// Test-only encoder for walk.bin / pop.bin, written from docs/reach-data.md (independent of the Python builder).
import { chordMm } from '../src/codec';

function varint(out: number[], v: number): void {
  while (v >= 128) { out.push((v % 128) | 128); v = Math.floor(v / 128); }
  out.push(v);
}
const zig = (v: number): number => (v < 0 ? -2 * v - 1 : 2 * v);

function container(magic: string, header: object, streams: number[][]): Uint8Array {
  let h = JSON.stringify(header);
  const hb = new TextEncoder().encode(h + ' '.repeat((4 - (new TextEncoder().encode(h).length % 4)) % 4));
  const parts: number[] = Array.from(new TextEncoder().encode(magic));
  const u32 = (n: number) => { parts.push(n & 255, (n >> 8) & 255, (n >> 16) & 255, (n >>> 24) & 255); };
  u32(hb.length); for (let i = 0; i < hb.length; i++) parts.push(hb[i]);
  for (const s of streams) { u32(s.length); for (let i = 0; i < s.length; i++) parts.push(s[i]); }
  return Uint8Array.from(parts);
}

export interface SynthWalk { lon: number[]; lat: number[]; edges: [number, number, number][] }
/** Nodes must already be in the order to store; edges are [a, b, metres] with a < b. */
export function encodeWalk(g: SynthWalk): Uint8Array {
  const lonQ = g.lon.map(v => Math.round(v * 1e6)), latQ = g.lat.map(v => Math.round(v * 1e6));
  const edges = [...g.edges].sort((x, y) => x[0] - y[0] || x[1] - y[1] || x[2] - y[2]);
  const s: number[][] = [[], [], [], [], []];
  let pl = 0, pa = 0;
  lonQ.forEach(v => { varint(s[0], zig(v - pl)); pl = v; });
  pl = 0; latQ.forEach(v => { varint(s[1], zig(v - pl)); pl = v; });
  for (const [a, b, w] of edges) {
    varint(s[2], a - pa); pa = a;
    varint(s[3], zig(b - a));
    varint(s[4], zig(Math.round(w * 1000) - chordMm(lonQ[a], latQ[a], lonQ[b], latQ[b])));
  }
  const mm = (a: number[]) => a.reduce((r, v) => [Math.min(r[0], v), Math.max(r[1], v)], [Infinity, -Infinity]);
  const bbox = [mm(g.lon)[0], mm(g.lat)[0], mm(g.lon)[1], mm(g.lat)[1]];
  return container('TRW1', { v: 1, nodes: g.lon.length, edges: edges.length, coordScale: 1e6, weightScale: 1000, bbox }, s);
}

/** cells: [node (-1 = unsnapped), snapMetres, residents]; sorted by node here. */
export function encodePop(cells: [number, number, number][]): Uint8Array {
  const c = [...cells].sort((a, b) => a[0] - b[0]);
  const s: number[][] = [[], [], []];
  let prev = 0, total = 0;
  const f32: number[] = [];
  for (const [node, snap, pop] of c) {
    varint(s[0], node + 1 - prev); prev = node + 1;
    varint(s[1], Math.round(snap * 100));
    f32.push(Math.fround(pop)); total += Math.fround(pop);
  }
  const dv = new DataView(new ArrayBuffer(4));
  for (let k = 0; k < 4; k++) for (const v of f32) { dv.setFloat32(0, v, true); s[2].push(dv.getUint8(k)); }
  return container('TRP1', { v: 2, cells: c.length, cellAreaKm2: 0.01, snapScale: 100, popEncoding: 'float32-byte-planes', totalPop: Math.round(total * 100) / 100 }, s);
}

/** A W x H street grid, `step` metres between neighbours, at latitude `lat`. Node id = y * W + x. */
export function gridCity(W: number, H: number, step = 100, lat = 50) {
  const dLat = step / 111195, dLon = step / (Math.cos(lat * Math.PI / 180) * 111195);
  const lonA: number[] = [], latA: number[] = [];
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { lonA.push(10 + x * dLon); latA.push(lat + y * dLat); }
  const edges: [number, number, number][] = [];
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x;
    if (x + 1 < W) edges.push([i, i + 1, step]);
    if (y + 1 < H) edges.push([i, i + W, step]);
  }
  return { lon: lonA, lat: latA, edges, W, H, step, at: (x: number, y: number): [number, number] => [lonA[y * W + x], latA[y * W + x]] };
}
