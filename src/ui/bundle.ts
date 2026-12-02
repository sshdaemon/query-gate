import { resolve } from 'node:path';
import { build } from 'esbuild';

const CLIENT_DIR = resolve(import.meta.dirname, 'client');

/** The page's browser code, bundled from the sources: its TypeScript, Lit and Shoelace parts. */
export async function clientBundle(): Promise<string> {
  const out = await build({
    entryPoints: [resolve(CLIENT_DIR, 'main.ts')],
    bundle: true,
    format: 'esm',
    target: 'es2022',
    write: false,
    legalComments: 'none',
    logLevel: 'silent',
  });
  return out.outputFiles[0]!.text;
}
