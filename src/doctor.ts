// Checks what query-gate depends on and says what to fix. Reads only: it opens no database
// connection and never reads the Keychain key itself.
import { execFileSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { configPath, loadConfig, type Config } from './core/config.js';
import { nativeDebuggerRisk } from './ui/debug-risk.js';
import { isPortOpen } from './ui/tunnel.js';

type Level = 'ok' | 'warn' | 'fail';

export async function doctor(explicitConfig?: string): Promise<number> {
  const lines: [Level, string][] = [];
  const say = (level: Level, text: string) => lines.push([level, text]);

  const major = Number(process.versions.node.split('.')[0]);
  say(
    major >= 24 ? 'ok' : 'fail',
    `node ${process.versions.node}${major >= 24 ? '' : ' (needs 24 or later)'}`,
  );

  const path = configPath(explicitConfig);
  let config: Config | undefined;
  try {
    config = loadConfig(explicitConfig);
    say('ok', `config ${path}`);
  } catch (e) {
    say('fail', (e as Error).message);
  }

  if (config) {
    checkDataDir(config.dataDir, say);
    for (const [name, c] of Object.entries(config.connections)) {
      const open = await isPortOpen(c.host, c.port);
      const how = [c.tls ? 'TLS' : 'no TLS', c.tunnel ? 'tunnel' : 'no tunnel'].join(', ');
      say(
        'ok',
        `connection ${name}: ${c.user}@${c.host}:${c.port}/${c.database} (${how}), port ${open ? 'open' : 'closed'}`,
      );
      if (c.tls && !existsSync(c.tls.ca))
        say('fail', `connection ${name}: CA bundle ${c.tls.ca} not found`);
      const bin = c.tunnel?.command[0];
      if (bin && !onPath(bin)) say('fail', `connection ${name}: tunnel command ${bin} not found`);
    }
  }

  for (const key of [
    'NODE_OPTIONS',
    ...Object.keys(process.env).filter(k => k.startsWith('DYLD_')),
  ]) {
    if (process.env[key]) say('fail', `${key} is set: the page server refuses to start with it`);
  }
  if (process.platform === 'darwin') {
    const risk = nativeDebuggerRisk(process.execPath);
    say(
      risk ? 'fail' : 'ok',
      risk ?? 'no native debugger can attach without asking (Developer Mode off)',
    );
    keychain(say);
  }

  for (const [level, text] of lines) console.log(`${level.padEnd(4)}  ${text}`);
  return lines.some(([level]) => level === 'fail') ? 1 : 0;
}

function checkDataDir(dir: string, say: (l: Level, t: string) => void): void {
  if (!existsSync(dir)) return say('ok', `data folder ${dir} (made on first use)`);
  const mode = statSync(dir).mode & 0o777;
  if (mode & 0o077)
    say(
      'warn',
      `data folder ${dir} is readable by others (mode ${mode.toString(8)}): chmod 700 it`,
    );
  else say('ok', `data folder ${dir}`);
  const cred = join(dir, 'credential.json');
  say(
    'ok',
    existsSync(cred)
      ? 'a Touch ID key is registered'
      : 'no Touch ID key yet (registered on the page)',
  );
}

/** Whether the sealing key's item exists; reading its attributes doesn't ask for permission. */
function keychain(say: (l: Level, t: string) => void): void {
  try {
    execFileSync(
      'security',
      ['find-generic-password', '-s', 'query-gate', '-a', 'credential-seal'],
      {
        stdio: 'ignore',
      },
    );
    say('ok', 'Keychain item for the key seal exists (each Connect asks to allow reading it)');
  } catch {
    say('ok', 'no Keychain item yet (made on the first Connect)');
  }
}

function onPath(bin: string): boolean {
  if (bin.includes('/')) return existsSync(bin);
  return (process.env.PATH ?? '').split(':').some(dir => dir && existsSync(join(dir, bin)));
}
