import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { isPortOpen, Tunnel, waitForPort } from '../src/ui/tunnel.js';

const freePort = () =>
  new Promise<number>(resolve => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });

/** Stands in for cloudflared: prints a sign-in link, then listens on the port a moment later. */
const fakeTunnel = (port: number) => [
  process.execPath,
  '-e',
  `console.log('Please open https://login.example.com/cli?token=abc to sign in');
   setTimeout(() => require('node:net').createServer(s => s.end()).listen(${port}, '127.0.0.1'), 300);`,
];

describe('Tunnel', () => {
  it('starts, picks up the sign-in link, opens the port, and stops', async () => {
    const port = await freePort();
    const changes: string[] = [];
    const tunnel = new Tunnel(
      fakeTunnel(port),
      join(mkdtempSync(join(tmpdir(), 'qg-t-')), 'tunnel.log'),
      () => changes.push('change'),
    );
    tunnel.start();
    await waitForPort('127.0.0.1', port, 10_000, () => (tunnel.running ? null : 'exited'));
    assert.equal(tunnel.signInUrl, 'https://login.example.com/cli?token=abc');
    assert.ok(changes.length > 0);
    tunnel.stop();
    await waitFor(async () => !(await isPortOpen('127.0.0.1', port)));
  });

  it('reports a tunnel that exits before the port opens', async () => {
    const port = await freePort();
    const tunnel = new Tunnel(
      [process.execPath, '-e', "console.error('no route'); process.exit(3)"],
      join(mkdtempSync(join(tmpdir(), 'qg-t-')), 'tunnel.log'),
      () => {},
    );
    tunnel.start();
    await assert.rejects(
      waitForPort('127.0.0.1', port, 10_000, () =>
        tunnel.running ? null : `exited ${tunnel.exitCode}: ${tunnel.recentLines(2).join(' ')}`,
      ),
      /exited 3: no route/,
    );
  });
});

async function waitFor(check: () => Promise<boolean>, ms = 5000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.fail('timed out');
}
