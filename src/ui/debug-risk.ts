import { execFileSync } from 'node:child_process';
import inspector from 'node:inspector';

type Run = (cmd: string, args: string[]) => string | null;

const run: Run = (cmd, args) => {
  try {
    return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch {
    return null;
  }
};

/**
 * Why another process could get into the page server's memory (a debugger, or code loaded
 * through the environment) and read the password there, or null when none can.
 */
export function debuggerRisk(): string | null {
  if (inspector.url()) return 'an inspector is open';
  return (
    launchRisk(process.execArgv, process.env) ??
    (process.platform === 'darwin' ? nativeDebuggerRisk(process.execPath) : null)
  );
}

/** The flags the query-gate command starts node with; `npm run dev` adds the tsx loader. */
const PLAIN = ['--disable-sigusr1'];
const DEV = ['--disable-sigusr1', '--import', 'tsx'];

export function launchRisk(execArgv: string[], env: NodeJS.ProcessEnv): string | null {
  if (env.NODE_OPTIONS)
    return `NODE_OPTIONS is set (${env.NODE_OPTIONS}), which can load other code into it`;
  const dyld = Object.keys(env).filter(k => k.startsWith('DYLD_'));
  if (dyld.length > 0)
    return `${dyld.join(', ')} ${dyld.length === 1 ? 'is' : 'are'} set, which can load other code into it`;
  if (!execArgv.includes('--disable-sigusr1')) {
    return 'it was started without --disable-sigusr1, so SIGUSR1 would open an inspector (start it with the query-gate command)';
  }
  const same = (a: string[]) =>
    a.length === execArgv.length && a.every((v, i) => v === execArgv[i]);
  if (same(DEV)) {
    // tsx keeps compiled code in a cache other processes can write: only without it.
    return env.TSX_DISABLE_CACHE === '1'
      ? null
      : 'tsx runs it with its compile cache on (set TSX_DISABLE_CACHE=1)';
  }
  if (!same(PLAIN)) return `node was started with other flags (${execArgv.join(' ')})`;
  return null;
}

/**
 * On macOS a native debugger (lldb) can attach to a binary signed with get-task-allow, as the
 * official node is, and with Developer Mode on it does so without asking.
 */
export function nativeDebuggerRisk(nodePath: string, exec: Run = run): string | null {
  const devMode = exec('DevToolsSecurity', ['-status']);
  if (devMode !== null && /disabled/i.test(devMode)) return null;
  const entitlements = exec('codesign', ['-d', '--entitlements', '-', '--xml', nodePath]);
  if (entitlements !== null && !/get-task-allow<\/key>\s*<true\/>/.test(entitlements)) return null;
  return 'macOS Developer Mode is on (or its state is unknown) and this node can be debugged, so another process could attach and read the password. Turn Developer Mode off (sudo DevToolsSecurity -disable), or run a node signed without get-task-allow';
}
