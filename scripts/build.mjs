// Compiles the sources into dist/, which is what the query-gate command runs: plain JS, no
// runtime transform and no compile cache anything else could write to.
import { execFileSync } from 'node:child_process';
import { cpSync, rmSync } from 'node:fs';
import { build } from 'esbuild';

rmSync('dist', { recursive: true, force: true });
execFileSync(process.execPath, ['node_modules/typescript/bin/tsc', '-p', 'tsconfig.build.json'], {
  stdio: 'inherit',
});
cpSync('src/ui/public', 'dist/ui/public', { recursive: true });
await build({
  entryPoints: ['src/ui/client/main.ts'],
  bundle: true,
  format: 'esm',
  target: 'es2022',
  outfile: 'dist/ui/public/app.js',
  legalComments: 'none',
  logLevel: 'warning',
});
