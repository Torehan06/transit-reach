// Bundles src/ into one dependency-free ES module (dist/reach-engine.js) and emits type declarations.
import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
await build({
  entryPoints: [join(here, 'src/index.ts')],
  bundle: true, format: 'esm', target: 'es2022', minify: false, sourcemap: true,
  outfile: join(here, 'dist/reach-engine.js'),
  legalComments: 'none',
});
const tsc = join(here, '../../node_modules/typescript/bin/tsc');
execFileSync(process.execPath, [tsc, '-p', join(here, 'tsconfig.json')], { stdio: 'inherit' });
console.log('built packages/reach-engine/dist');
