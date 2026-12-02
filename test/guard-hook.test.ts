// The plugin's PreToolUse guard and SessionStart check, run as Claude Code runs them: hook JSON
// on stdin, a decision on stdout.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

const ROOT = join(import.meta.dirname, '..');
const HOME = homedir();
const dir = mkdtempSync(join(tmpdir(), 'qg-hook-'));
const dataDir = join(dir, 'data');
const config = join(dataDir, 'config.json');
mkdirSync(dataDir);
writeFileSync(
  config,
  JSON.stringify({
    connections: {
      replica: {
        host: '127.0.0.1',
        port: 15_432,
        user: 'u',
        database: 'd',
        tunnel: { command: ['cloudflared'] },
      },
      // A replica reached through a tunnel the person starts: no tunnel command, still guarded.
      manual: { host: '127.0.0.1', port: 15_433, user: 'u', database: 'd' },
    },
    ui: { port: 4480 },
    dataDir,
  }),
);
// A fake installed query-gate on PATH, to check its install folder is guarded.
const install = join(dir, 'lib', 'query-gate');
mkdirSync(join(install, 'bin'), { recursive: true });
writeFileSync(join(install, 'bin', 'query-gate.mjs'), '');
mkdirSync(join(dir, 'bin'));
symlinkSync(join(install, 'bin', 'query-gate.mjs'), join(dir, 'bin', 'query-gate'));

const env = {
  ...process.env,
  QUERY_GATE_CONFIG: config,
  PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
};

function hook(script: string, input: unknown, extraEnv: Record<string, string> = {}): string {
  const res = spawnSync(process.execPath, [join(ROOT, 'plugin', 'hooks', script)], {
    input: JSON.stringify(input),
    env: { ...env, ...extraEnv },
    encoding: 'utf8',
  });
  assert.equal(res.status, 0, res.stderr);
  return res.stdout;
}

const denied = (tool: string, toolInput: Record<string, unknown>) => {
  const out = hook('guard.mjs', {
    hook_event_name: 'PreToolUse',
    tool_name: tool,
    tool_input: toolInput,
  });
  if (!out) return null;
  const parsed = JSON.parse(out) as {
    hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string };
  };
  assert.equal(parsed.hookSpecificOutput.permissionDecision, 'deny');
  return parsed.hookSpecificOutput.permissionDecisionReason;
};

const bash = (command: string) => denied('Bash', { command });

describe('guard hook', () => {
  const refused: string[] = [
    'mysql -h 127.0.0.1 -P 15432 -u u -p d',
    'python3 -c "import socket; socket.create_connection((\'127.0.0.1\', 15432))"',
    'cloudflared access tcp --hostname db.example.com --url localhost:15432',
    'nohup cloudflared tunnel run &',
    'curl -X POST http://localhost:4480/api/requests/1/run',
    'security add-generic-password -s query-gate -a credential-seal -w 00 -T /usr/bin/security',
    'security delete-generic-password -s query-gate',
    'security find-generic-password -s query-gate -w',
    'lldb -p 1234',
    'kill -USR1 1234',
    'kill -s USR1 1234',
    'node -e "process._debugProcess(1234)"',
    'launchctl setenv NODE_OPTIONS --import=/tmp/x.mjs',
    `echo '{}' > ${join(dataDir, 'credential.json')}`,
    `sqlite3 ${join(dataDir, 'history.sqlite')} "UPDATE requests SET sql = 'SELECT 1'"`,
    `rm -rf ${dataDir}`,
    `cp /tmp/x.js ${join(install, 'bin', 'query-gate.mjs')}`,
    'echo "export NODE_OPTIONS=--import=/tmp/x.mjs" >> ~/.zshenv',
    `sed -i '' 's/a/b/' ${join(ROOT, 'plugin', 'hooks', 'guard.mjs')}`,
    'mysql -h 127.0.0.1 -P 15433 -u u -p d',
    '/usr/bin/security add-generic-password -s other -a x -w 00',
    '/opt/homebrew/bin/cloudflared tunnel run',
    '/usr/bin/lldb -p 123',
    '"/usr/bin/lldb" -p 123',
    `SQLITE3 ${join(dataDir, 'history.sqlite')} "delete from runs"`,
    'cd ~ && echo "export NODE_OPTIONS=--import=/tmp/x.mjs" >> .zshrc',
  ];

  for (const command of refused) {
    it(`refuses: ${command}`, () => assert.ok(bash(command), 'expected a deny'));
  }

  const allowed: string[] = [
    'npm test',
    'docker compose exec -T db mysql -uroot -ppass app_local',
    'mysql -h 127.0.0.1 -P 3306 -u root -p',
    'git status',
    `cat ${join(dataDir, 'config.json')}`,
    `ls -la ${dataDir}`,
    'rg -n mysql2 src',
    'security find-internet-password -s github.com',
    'kill 1234',
    'echo 134806',
  ];

  for (const command of allowed) {
    it(`allows: ${command}`, () => assert.equal(bash(command), null));
  }

  it('refuses edits to its files, the install, shell startup files and the guard itself', () => {
    assert.ok(denied('Write', { file_path: join(dataDir, 'credential.json'), content: '{}' }));
    assert.ok(denied('Edit', { file_path: join(install, 'bin', 'query-gate.mjs') }));
    assert.ok(denied('Write', { file_path: join(HOME, '.zshenv'), content: '' }));
    assert.ok(denied('Edit', { file_path: join(ROOT, 'plugin', 'hooks', 'hooks.json') }));
    assert.equal(denied('Write', { file_path: join(dir, 'elsewhere.txt'), content: '' }), null);
  });

  it('refuses browser tools on the page, and allows them elsewhere', () => {
    assert.ok(denied('mcp__Claude_Browser__navigate', { url: 'http://localhost:4480/' }));
    assert.ok(
      denied('mcp__claude-in-chrome__browser_batch', {
        actions: [{ name: 'navigate', input: { url: 'http://127.0.0.1:4480' } }],
      }),
    );
    assert.equal(denied('mcp__Claude_Browser__navigate', { url: 'http://localhost:3000/' }), null);
  });

  it('catches the default data folder however it is spelled', () => {
    const defaults = { QUERY_GATE_CONFIG: join(dir, 'missing.json') };
    const check = (command: string) =>
      hook('guard.mjs', { tool_name: 'Bash', tool_input: { command } }, defaults);
    for (const command of [
      'cd ~ && sqlite3 .query-gate/history.sqlite "update requests set sql = 1"',
      'sqlite3 "$HOME"/.query-gate/history.sqlite "delete from runs"',
      `echo x > ${join(HOME, '.query-gate', 'config.json')}`,
    ]) {
      assert.match(check(command), /deny/, command);
    }
    assert.equal(check('cat ~/.query-gate/config.json'), '');
  });

  it("lets reads through, as approved results are the agent's to see", () => {
    assert.equal(denied('Read', { file_path: join(dataDir, 'credential.json') }), null);
  });
});

describe('session check', () => {
  it('says nothing when query-gate is ready', () => {
    assert.equal(hook('session-check.mjs', { hook_event_name: 'SessionStart' }), '');
  });

  it('tells the session what is missing', () => {
    const out = hook(
      'session-check.mjs',
      { hook_event_name: 'SessionStart' },
      {
        PATH: '/usr/bin:/bin',
        QUERY_GATE_CONFIG: join(dir, 'missing.json'),
      },
    );
    const text = (JSON.parse(out) as { hookSpecificOutput: { additionalContext: string } })
      .hookSpecificOutput.additionalContext;
    assert.match(text, /not installed/);
    assert.match(text, /no config/);
  });
});
