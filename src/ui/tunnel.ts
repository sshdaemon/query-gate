import { spawn, type ChildProcess } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { connect } from 'node:net';

export function isPortOpen(host: string, port: number, timeoutMs = 1000): Promise<boolean> {
  return new Promise(resolve => {
    const socket = connect({ host, port });
    const done = (open: boolean) => {
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

/** A tunnel process this tool started, and therefore the only kind it ever stops. */
export class Tunnel {
  private child: ChildProcess | null = null;
  private lines: string[] = [];
  signInUrl: string | null = null;
  exitCode: number | null = null;

  constructor(
    private readonly command: string[],
    private readonly logPath: string,
    private readonly onChange: () => void,
  ) {}

  get running(): boolean {
    return this.child !== null && this.exitCode === null;
  }

  start(): void {
    const [cmd, ...args] = this.command;
    this.log(`--- ${new Date().toISOString()} starting: ${this.command.join(' ')}`);
    const child = spawn(cmd!, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    this.child = child;
    const onData = (buf: Buffer) => {
      for (const line of buf.toString('utf8').split(/\r?\n/)) {
        if (!line.trim()) continue;
        this.log(line);
        const url = line.match(/https:\/\/[^\s"'<>]+/)?.[0];
        if (url && !this.signInUrl) {
          this.signInUrl = url;
          this.onChange();
        }
      }
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    child.once('error', err => {
      this.log(`failed to start: ${err.message}`);
      this.exitCode = -1;
      this.onChange();
    });
    child.once('exit', (code, signal) => {
      this.log(`exited: ${code ?? signal}`);
      this.exitCode = code ?? -1;
      this.onChange();
    });
  }

  stop(): void {
    if (this.running) this.child?.kill('SIGTERM');
    this.child = null;
  }

  recentLines(n = 30): string[] {
    return this.lines.slice(-n);
  }

  private log(line: string): void {
    this.lines.push(line);
    if (this.lines.length > 500) this.lines.splice(0, this.lines.length - 500);
    try {
      appendFileSync(this.logPath, `${line}\n`);
    } catch {
      // The log is a convenience; the page keeps the recent lines anyway.
    }
  }
}

export async function waitForPort(
  host: string,
  port: number,
  timeoutMs: number,
  stillTrying: () => string | null,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await isPortOpen(host, port, 500)) return;
    const reason = stillTrying();
    if (reason) throw new Error(reason);
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  throw new Error(`Nothing answers on ${host}:${port} after ${Math.round(timeoutMs / 1000)}s.`);
}
