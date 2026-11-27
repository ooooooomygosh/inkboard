// Bundles the scheduled-job runner (node/main.mjs + the Worker's src/) into one file for Node.
import * as esbuild from 'esbuild';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
await esbuild.build({
  entryPoints: [path.join(root, 'main.mjs')],
  outfile: path.join(root, 'dist/inkboard-cron.mjs'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node24',
  legalComments: 'none',
  logLevel: 'warning',
  // for any CommonJS dependency that calls require() on a Node built-in
  banner: { js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);" },
});
