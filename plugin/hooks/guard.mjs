#!/usr/bin/env node
// PreToolUse guard for query-gate. The gate holds without it (no password, Touch ID per batch, a
// confirm per query); this keeps the agent from even trying the ways around it: reaching the
// database or the page server directly, starting its own tunnel, touching query-gate's files, the
// Keychain item or its install, loading code into the page server, or attaching a debugger.
// Plain JS with no dependencies, so it runs from the plugin folder whatever else is installed.
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const HOME = homedir();
const SHELL_STARTUP = [
  '.zshenv',
  '.zshrc',
  '.zprofile',
  '.zlogin',
  '.bashrc',
  '.bash_profile',
  '.profile',
];

/** What the guard protects, from query-gate's config (or its defaults). */
export function context(env = process.env) {
  const path = resolve(env.QUERY_GATE_CONFIG ?? join(HOME, '.query-gate', 'config.json'));
  let config = {};
  try {
    config = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    // No config yet: guard the defaults.
  }
  const conns = Object.values(config.connections ?? {});
  return {
    uiPort: Number(config.ui?.port ?? 4480),
    // Every configured connection is guarded; a local copy outside the config stays usable.
    dbPorts: conns.filter(Boolean).map(c => Number(c.port ?? 3306)),
    dataDir: resolve(
      typeof config.dataDir === 'string' ? expand(config.dataDir) : join(HOME, '.query-gate'),
    ),
    configPath: path,
    installDir: installDir(env),
    pluginDir: resolve(dirname(new URL(import.meta.url).pathname), '..'),
  };
}

/** The deny reason for this tool call, or null to let it through. */
export function decide(input, ctx) {
  const tool = String(input.tool_name ?? '');
  const args = input.tool_input ?? {};
  if (tool === 'Bash') return bash(String(args.command ?? ''), ctx);
  if (['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(tool)) {
    const file = String(args.file_path ?? args.notebook_path ?? '');
    return file ? writeTarget(resolve(expand(file)), ctx) : null;
  }
  if (/^mcp__.*(Browser|claude-in-chrome)/.test(tool)) {
    const text = JSON.stringify(args);
    if (new RegExp(`(localhost|127\\.0\\.0\\.1|\\[::1\\]):${ctx.uiPort}\\b`).test(text)) {
      return `query-gate: the page at localhost:${ctx.uiPort} is for the person only. Use the query-gate MCP tools.`;
    }
  }
  return null;
}

function bash(cmd, ctx) {
  const words = cmd.toLowerCase();
  if (/(^|[\s;&|(`'"/])cloudflared\b/.test(words))
    return deny("starting a tunnel is the page server's job.");
  for (const port of [...ctx.dbPorts, ctx.uiPort]) {
    if (new RegExp(`(^|[^0-9])${port}([^0-9]|$)`).test(cmd)) {
      return deny(
        port === ctx.uiPort
          ? `the page server (port ${port}) is for the person only.`
          : `port ${port} is a database query-gate guards.`,
      );
    }
  }
  if (/(^|[\s;&|(`'"/])security\s/.test(words)) {
    if (/query-gate|credential-seal/.test(words))
      return deny("query-gate's Keychain item is off limits.");
    if (
      /\s(add|delete|set)-(generic|internet)-password|\s(import|delete-keychain|create-keychain|unlock-keychain|set-keychain-settings)\b/.test(
        words,
      )
    ) {
      return deny('changing Keychain items is off limits while query-gate guards its key there.');
    }
  }
  if (/(^|[\s;&|(`'"/])(lldb|gdb|dtrace|dtruss)\b/.test(words))
    return deny('attaching a debugger is off limits.');
  if (
    /_debugprocess|kill\s+(-s\s+)?-?(usr1|sigusr1|30)\b|pkill\s+-(usr1|sigusr1|30)\b/.test(words)
  ) {
    return deny("sending SIGUSR1 (a debugger's way in) is off limits.");
  }
  if (/launchctl\s+(setenv|putenv)/.test(words))
    return deny('setting login-wide environment variables is off limits.');
  for (const [dir, what] of protectedPaths(ctx)) {
    if (mentions(cmd, dir) && writes(cmd)) return deny(`${what} can't be changed from here.`);
  }
  for (const file of SHELL_STARTUP) {
    if (
      // From ~, $HOME, an absolute path or relative to home: the file name is enough.
      new RegExp(`(^|[\\s/'"=])${escape(file)}\\b`).test(words) &&
      writes(cmd)
    ) {
      return deny(`shell startup files (${file}) can't be changed from here.`);
    }
  }
  return null;
}

function deny(why) {
  return `query-gate: ${why} Ask the person, or use the query-gate MCP tools (propose, wait_result).`;
}

function writeTarget(file, ctx) {
  const targets = spellings(file);
  for (const [dir, what] of protectedPaths(ctx)) {
    if (targets.some(t => t === dir || t.startsWith(`${dir}/`)))
      return `query-gate: ${what} can't be changed from here.`;
  }
  if (SHELL_STARTUP.some(f => file === join(HOME, f))) {
    return "query-gate: shell startup files can't be changed from here.";
  }
  return null;
}

function protectedPaths(ctx) {
  const paths = [
    [ctx.dataDir, "query-gate's data (results, its config, the Touch ID key)"],
    [dirname(ctx.configPath), "query-gate's config"],
    [ctx.pluginDir, "query-gate's guard"],
  ];
  if (ctx.installDir) paths.push([ctx.installDir, 'the installed query-gate']);
  return paths.flatMap(([dir, what]) => spellings(dir).map(d => [d, what]));
}

/** A path as written and as resolved: on macOS /var and /tmp are links into /private. */
function spellings(path) {
  let real = path;
  try {
    real = realpathSync(path);
  } catch {
    // Not there (yet): the spelling given is all there is.
  }
  const all = [path, real].flatMap(p =>
    p.startsWith('/private/') ? [p, p.slice('/private'.length)] : [p],
  );
  return [...new Set(all)];
}

/** Whether a command may change files: redirects, copies, in-place edits, interpreters. */
function writes(cmd) {
  return /(^|[^<>&0-9])>{1,2}(?!&)|\btee\b|\b(cp|mv|rm|rmdir|ln|touch|chmod|chown|install|rsync|dd|truncate|mkdir|unlink|sqlite3|patch|git)\b|\bsed\s+-i|\b(perl|ruby)\s+-[a-z]*[ip]|\b(node|python3?|deno|bun|osascript)\b/i.test(
    cmd,
  );
}

/** Whether a command names the folder: absolute, from ~ or $HOME, or relative to home. */
function mentions(cmd, dir) {
  const forms = [dir];
  // The part under home is enough: "$HOME"/x, cd ~ && x and the like all contain it.
  if (dir.startsWith(`${HOME}/`)) forms.push(dir.slice(HOME.length + 1));
  return forms.some(f => cmd.includes(f));
}

/** Where the query-gate on PATH is installed, so its files can be guarded. */
function installDir(env) {
  for (const dir of String(env.PATH ?? '').split(':')) {
    const bin = join(dir, 'query-gate');
    if (!dir || !existsSync(bin)) continue;
    try {
      return resolve(dirname(realpathSync(bin)), '..');
    } catch {
      return null;
    }
  }
  return null;
}

function expand(p) {
  return p.startsWith('~/') ? join(HOME, p.slice(2)) : p;
}

function escape(s) {
  return s.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function main() {
  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  let input;
  try {
    input = JSON.parse(raw);
  } catch {
    return;
  }
  const reason = decide(input, context());
  if (reason) {
    process.stdout.write(
      JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: reason,
        },
      }),
    );
  }
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(new URL(import.meta.url).pathname)
) {
  await main();
}
