// The page server holds the password, so no other process may open a debugger on it.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { isPortOpen } from '../src/ui/tunnel.js';

const ROOT = join(import.meta.dirname, '..');

function tempConfig(port: number): string {
  const dir = mkdtempSync(join(tmpdir(), 'qg-insp-'));
  const path = join(dir, 'config.json');
  writeFileSync(
    path,
    JSON.stringify({
      connections: {
        main: {
          host: '127.0.0.1',
          user: 'u',
          database: 'd',
          tls: { ca: '/dev/null', servername: 'db' },
        },
      },
      ui: { port },
      dataDir: join(dir, 'data'),
    }),
  );
  return path;
}

describe('the page server and debuggers', () => {
  it('ignores SIGUSR1 when started with the query-gate command', async t => {
    if (await isPortOpen('127.0.0.1', 9229)) return t.skip('something already listens on 9229');
    // The test runner's own loader settings must not leak into the gate it starts.
    const { NODE_OPTIONS: _, ...env } = process.env;
    const child = spawn(join(ROOT, 'bin', 'query-gate.mjs'), ['ui', '--config', tempConfig(4496)], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env,
    });
    try {
      await new Promise<void>((resolve, reject) => {
        child.stdout.on('data', (b: Buffer) => b.toString().includes('open http') && resolve());
        child.once('exit', code => reject(new Error(`exited ${code}`)));
      });
      process.kill(child.pid!, 'SIGUSR1');
      await new Promise(resolve => setTimeout(resolve, 800));
      assert.equal(await isPortOpen('127.0.0.1', 9229), false);
    } finally {
      child.kill('SIGTERM');
    }
  });

  it('refuses to start without --disable-sigusr1', async () => {
    const child = spawn(
      process.execPath,
      ['--import', 'tsx', join(ROOT, 'src', 'cli.ts'), 'ui', '--config', tempConfig(4495)],
      { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let err = '';
    child.stderr.on('data', (b: Buffer) => (err += b.toString()));
    const code = await new Promise<number | null>(resolve => child.once('exit', resolve));
    assert.equal(code, 1);
    assert.match(err, /refusing to start the page server/);
  });

  it('points the built command at npm run dev for --dev', async () => {
    const { NODE_OPTIONS: _, ...env } = process.env;
    const child = spawn(
      join(ROOT, 'bin', 'query-gate.mjs'),
      ['ui', '--dev', '--config', tempConfig(4493)],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
        env,
      },
    );
    let err = '';
    child.stderr.on('data', (b: Buffer) => (err += b.toString()));
    const code = await new Promise<number | null>(resolve => child.once('exit', resolve));
    assert.equal(code, 1);
    assert.match(err, /npm run dev -- ui --dev/);
  });
});
