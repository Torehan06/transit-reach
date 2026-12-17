import { parseCity, type CityFiles, type ReachCity } from './city';
import type { LinesFile, StationsFile } from './types';

export interface LoadOptions {
  /** Custom fetch (tests, workers with auth). Default: globalThis.fetch. */
  fetch?: typeof fetch;
  /** Check every file against the sha256 in manifest.json (needs crypto.subtle; default true when available). */
  verify?: boolean;
  /** Expected sha256 of manifest.json (pin). A mismatch throws. */
  manifestSha256?: string;
}

export interface CityManifest {
  v: 1;
  version: number;
  city: string;
  built: string;
  files: Record<string, { bytes: number; sha256: string }>;
  [k: string]: unknown;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes as unknown as ArrayBuffer);
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}

async function gunzipIfNeeded(bytes: Uint8Array): Promise<Uint8Array> {
  if (bytes.length > 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
    const stream = new Blob([bytes as unknown as ArrayBuffer]).stream().pipeThrough(new DecompressionStream('gzip'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }
  return bytes;
}

/**
 * Fetch `<baseUrl>/<cityId>/{manifest,stations,lines}.json` and `{walk,pop}.bin`, verify them and build the engine.
 * `baseUrl` is the version directory, e.g. `https://example.org/reach/v1` (no trailing slash needed).
 */
export async function loadCity(baseUrl: string, cityId: string, opts: LoadOptions = {}): Promise<ReachCity> {
  const f = opts.fetch ?? globalThis.fetch.bind(globalThis);
  const base = `${baseUrl.replace(/\/+$/, '')}/${encodeURIComponent(cityId)}`;
  const get = async (name: string): Promise<Uint8Array> => {
    const r = await f(`${base}/${name}`);
    if (!r.ok) throw new Error(`reach data: ${name} for ${cityId}: HTTP ${r.status}`);
    return new Uint8Array(await r.arrayBuffer());
  };
  const manifestBytes = await get('manifest.json');
  const canVerify = opts.verify ?? (typeof globalThis.crypto?.subtle !== 'undefined');
  if (opts.manifestSha256 && (await sha256Hex(manifestBytes)) !== opts.manifestSha256) throw new Error(`reach data: manifest of ${cityId} does not match the pinned sha256`);
  const manifest = JSON.parse(new TextDecoder().decode(manifestBytes)) as CityManifest;
  const names = ['stations.json', 'lines.json', 'walk.bin', 'pop.bin'] as const;
  const raw = await Promise.all(names.map(get));
  if (canVerify) {
    for (let i = 0; i < names.length; i++) {
      const want = manifest.files[names[i]];
      if (!want) throw new Error(`reach data: manifest of ${cityId} lacks ${names[i]}`);
      if (raw[i].length !== want.bytes || (await sha256Hex(raw[i])) !== want.sha256) throw new Error(`reach data: ${names[i]} of ${cityId} does not match its manifest`);
    }
  }
  const [stations, lines, walk, pop] = await Promise.all(raw.map(gunzipIfNeeded));
  const files: CityFiles = {
    id: cityId,
    stations: JSON.parse(new TextDecoder().decode(stations)) as StationsFile,
    lines: JSON.parse(new TextDecoder().decode(lines)) as LinesFile,
    walk, pop,
  };
  return parseCity(files);
}
