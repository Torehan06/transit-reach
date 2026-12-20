import { cityAsset } from './station-catalog.ts';
import type { AnalysisData } from './network-analysis';
import type { ModeCode } from './types';

/**
 * Loader/decoder for analysis bundles. v1 = JSON gzip (<id>.json.gz); v2 = compact binary gzip (<id>.bin.gz),
 * whose byte layout is documented in pipeline/analysis_codec.py. Both decode to the same AnalysisData
 * shape (tuple arrays), with `version: 1` kept so existing consumers keep working.
 */
const COORD_SCALE = 1_000_000;
const WEIGHT_SCALE = 1000;
const SNAP_SCALE = 100;
const M_PER_DEG = 111195;
const RAD = Math.PI / 180;

interface V2Header {
  version: 2;
  boundary: string;
  stationFingerprint: string;
  districtsAvailable: boolean;
  districtSource?: string | null;
  districtUnavailableReason?: string;
  districtPopulationAssignedFraction?: number;
  provenance?: Record<string, unknown>;
  counts: { nodes: number; edges: number; cells: number };
  stations: [number, ModeCode, [number, number][]][];
  districts: { name: string; geometry: GeoJSON.Geometry | null }[];
}

/** Decode `count` LEB128 varints from bytes[start, end) into doubles (values stay below 2^53). */
function readVarints(bytes: Uint8Array, start: number, end: number, count: number): Float64Array {
  const out = new Float64Array(count);
  let p = start;
  for (let i = 0; i < count; i++) {
    let b = bytes[p++];
    if (b < 128) { out[i] = b; continue; }
    let v = b & 127, mul = 128;
    while (true) {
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

/** Chord length in mm between quantised points; must mirror chord_mm() in analysis_codec.py. */
function chordMm(lonA: number, latA: number, lonB: number, latB: number): number {
  const latMid = (latA + latB) / 2 / COORD_SCALE;
  const dx = (lonB - lonA) / COORD_SCALE * Math.cos(latMid * RAD) * M_PER_DEG;
  const dy = (latB - latA) / COORD_SCALE * M_PER_DEG;
  return Math.floor(Math.hypot(dx, dy) * WEIGHT_SCALE + 0.5);
}

export function decodeAnalysisV2(bytes: Uint8Array): AnalysisData {
  if (bytes.length < 8 || bytes[0] !== 0x54 || bytes[1] !== 0x52 || bytes[2] !== 0x41 || bytes[3] !== 0x32) throw new Error('not an analysis v2 bundle');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const headerLength = view.getUint32(4, true);
  const header = JSON.parse(new TextDecoder().decode(bytes.subarray(8, 8 + headerLength))) as V2Header;
  if (header.version !== 2) throw new Error('unsupported analysis bundle version');
  let offset = 8 + headerLength;
  const streams: [number, number][] = [];
  for (let i = 0; i < 9; i++) {
    const length = view.getUint32(offset, true);
    streams.push([offset + 4, offset + 4 + length]);
    offset += 4 + length;
  }
  const { nodes: nn, edges: ne, cells: nc } = header.counts;
  const lonRaw = readVarints(bytes, streams[0][0], streams[0][1], nn);
  const latRaw = readVarints(bytes, streams[1][0], streams[1][1], nn);
  const lonQ = new Float64Array(nn), latQ = new Float64Array(nn);
  const nodes: [number, number][] = new Array(nn);
  let lo = 0, la = 0;
  for (let i = 0; i < nn; i++) {
    lo += unzig(lonRaw[i]); la += unzig(latRaw[i]);
    lonQ[i] = lo; latQ[i] = la;
    nodes[i] = [lo / COORD_SCALE, la / COORD_SCALE];
  }
  const aRaw = readVarints(bytes, streams[2][0], streams[2][1], ne);
  const bRaw = readVarints(bytes, streams[3][0], streams[3][1], ne);
  const wRaw = readVarints(bytes, streams[4][0], streams[4][1], ne);
  const edges: [number, number, number][] = new Array(ne);
  let a = 0;
  for (let i = 0; i < ne; i++) {
    a += aRaw[i];
    const b = a + unzig(bRaw[i]);
    edges[i] = [a, b, (unzig(wRaw[i]) + chordMm(lonQ[a], latQ[a], lonQ[b], latQ[b])) / WEIGHT_SCALE];
  }
  const nodeRaw = readVarints(bytes, streams[5][0], streams[5][1], nc);
  const snapRaw = readVarints(bytes, streams[6][0], streams[6][1], nc);
  const distRaw = readVarints(bytes, streams[7][0], streams[7][1], nc);
  const planes = bytes.subarray(streams[8][0], streams[8][1]);
  if (planes.length !== nc * 4) throw new Error('population stream length mismatch');
  const popBytes = new Uint8Array(nc * 4);
  for (let k = 0; k < 4; k++) for (let i = 0; i < nc; i++) popBytes[i * 4 + k] = planes[k * nc + i];
  const pops = new Float32Array(popBytes.buffer);
  const cells: [number, number, number, number][] = new Array(nc);
  let node = 0;
  for (let i = 0; i < nc; i++) {
    node += nodeRaw[i];
    cells[i] = [node - 1, snapRaw[i] / SNAP_SCALE, pops[i], distRaw[i]];
  }
  return {
    version: 1, formatVersion: 2, nodes, edges, cells, stations: header.stations, districts: header.districts,
    boundary: header.boundary, stationFingerprint: header.stationFingerprint, districtsAvailable: header.districtsAvailable,
    districtSource: header.districtSource, districtUnavailableReason: header.districtUnavailableReason,
    districtPopulationAssignedFraction: header.districtPopulationAssignedFraction, provenance: header.provenance,
  };
}

const asset = (path: string) => new URL(path, new URL(import.meta.env.BASE_URL, location.origin)).href;

/** Browsers decode Content-Encoding gzip transparently; static hosts may serve raw .gz bytes, so sniff the magic. */
async function gunzipIfNeeded(buffer: ArrayBuffer): Promise<Uint8Array | null> {
  const bytes = new Uint8Array(buffer);
  if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) return bytes;
  if (typeof DecompressionStream === 'undefined') return null;
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export async function loadAnalysis(city: string): Promise<AnalysisData | null> {
  try {
    const manifestResponse = await fetch(asset('data/analysis/manifest.json'));
    if (!manifestResponse.ok) return null;
    const manifest = await manifestResponse.json() as { version: number; cities: string[]; compression: string; formats?: Record<string, 'v1' | 'v2'> };
    if ((manifest.version !== 1 && manifest.version !== 2) || manifest.compression !== 'gzip' || !Array.isArray(manifest.cities) || !manifest.cities.includes(city)) return null;
    const format = manifest.version === 2 ? manifest.formats?.[city] : 'v1';
    if (format !== 'v1' && format !== 'v2') return null;
    const response = await fetch(asset(cityAsset(city, `analysis/${city}.${format === 'v2' ? 'bin.gz' : 'json.gz'}`)));
    if (!response.ok) return null;
    const bytes = await gunzipIfNeeded(await response.arrayBuffer());
    if (!bytes) return null;
    if (format === 'v2') return decodeAnalysisV2(bytes);
    const data = JSON.parse(new TextDecoder().decode(bytes)) as AnalysisData;
    data.formatVersion = 1;
    return data;
  } catch { return null; }
}
