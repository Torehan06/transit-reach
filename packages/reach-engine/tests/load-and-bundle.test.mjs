import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

register('../../../tests/ts-loader.mjs', import.meta.url);
const { encodeWalk, encodePop, gridCity } = await import('./encode.ts');
const { loadCity } = await import('../src/load.ts');

const sha = b => createHash('sha256').update(b).digest('hex');

function files() {
  const g = gridCity(6, 6);
  const enc = new TextEncoder();
  const stations = enc.encode(JSON.stringify({ v: 1, city: 'tiny', stations: [[0, 'A', 'm', g.lat[0], g.lon[0], 1, [[0, 5]]]] }));
  const lines = enc.encode(JSON.stringify({ v: 1, models: {}, lines: [] }));
  const cells = []; for (let i = 0; i < 36; i++) cells.push([i, 20, 5]);
  return { 'stations.json': stations, 'lines.json': lines, 'walk.bin': encodeWalk(g), 'pop.bin': encodePop(cells) };
}
function fakeFetch(map) {
  return async url => {
    const name = url.split('/').pop();
    const body = map[name];
    return body ? { ok: true, status: 200, arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) } : { ok: false, status: 404 };
  };
}
function manifestFor(f) {
  const m = { v: 1, version: 1, city: 'tiny', built: '2000-01-01', files: {} };
  for (const [k, v] of Object.entries(f)) m.files[k] = { bytes: v.length, sha256: sha(v) };
  return new TextEncoder().encode(JSON.stringify(m));
}

test('loadCity verifies every file against the manifest and accepts gzip-wrapped files', async () => {
  const f = files();
  const manifest = manifestFor(f);
  const city = await loadCity('https://example.org/reach/v1/', 'tiny', { fetch: fakeFetch({ ...f, 'manifest.json': manifest }) });
  assert.equal(city.nodeCount, 36);
  assert.ok(city.coverage('all', 800).cells > 0);
  // pinned manifest hash
  await loadCity('https://example.org/reach/v1', 'tiny', { fetch: fakeFetch({ ...f, 'manifest.json': manifest }), manifestSha256: sha(manifest) });
  await assert.rejects(loadCity('https://example.org/reach/v1', 'tiny', { fetch: fakeFetch({ ...f, 'manifest.json': manifest }), manifestSha256: '0'.repeat(64) }), /pinned/);
  // a corrupted file is refused
  const bad = { ...f, 'walk.bin': Uint8Array.from(f['walk.bin']).map((b, i) => (i === 100 ? b ^ 1 : b)) };
  await assert.rejects(loadCity('x', 'tiny', { fetch: fakeFetch({ ...bad, 'manifest.json': manifest }) }), /does not match its manifest/);
  // gzip-wrapped binaries (what a host that compresses on the fly, or a gz mirror, delivers)
  const gz = { ...f, 'walk.bin': gzipSync(f['walk.bin']), 'pop.bin': gzipSync(f['pop.bin']) };
  const gzCity = await loadCity('x', 'tiny', { fetch: fakeFetch({ ...gz, 'manifest.json': manifestFor(gz) }) });
  assert.equal(gzCity.cellCount, 36);
  await assert.rejects(loadCity('x', 'tiny', { fetch: fakeFetch({}) }), /HTTP 404/);
});

test('the built bundle is one dependency-free ES module with declarations', async () => {
  const dir = fileURLToPath(new URL('..', import.meta.url));
  execFileSync(process.execPath, ['build.mjs'], { cwd: dir, stdio: 'pipe' });
  const js = readFileSync(`${dir}/dist/reach-engine.js`, 'utf8');
  assert.ok(!/^\s*import\s/m.test(js) && !/require\(/.test(js), 'bundle must not import anything');
  const mod = await import(pathToFileURL(`${dir}/dist/reach-engine.js`).href);
  for (const name of ['loadCity', 'parseCity', 'ReachCity', 'decodeWalk', 'decodePop']) assert.equal(typeof mod[name], 'function', name);
  const dts = readFileSync(`${dir}/dist/types/index.d.ts`, 'utf8');
  assert.match(dts, /loadCity/);
  // the bundle behaves like the source
  const f = files();
  const city = mod.parseCity({ id: 'tiny', stations: JSON.parse(new TextDecoder().decode(f['stations.json'])), lines: JSON.parse(new TextDecoder().decode(f['lines.json'])), walk: f['walk.bin'], pop: f['pop.bin'] });
  assert.equal(city.nodeCount, 36);
  assert.ok(city.coverage('all', 800).cells > 0);
});
