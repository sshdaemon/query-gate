#!/usr/bin/env -S node --disable-sigusr1
// Runs the compiled build only: no TypeScript transform at run time.
import { existsSync } from 'node:fs';

const cli = new URL('../dist/cli.js', import.meta.url);
if (!existsSync(cli)) {
  console.error('query-gate: not built. Run `npm run build` in the query-gate folder.');
  process.exit(1);
}
await import(cli.href);
