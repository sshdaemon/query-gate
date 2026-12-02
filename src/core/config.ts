import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export interface TunnelConfig {
  command: string[];
}

/**
 * Optional TLS to the database: the server's certificate must chain to this CA and name this
 * host before the password is sent. For servers that require TLS, or when the local leg isn't
 * trusted.
 */
export interface TlsConfig {
  ca: string; // path to the CA bundle (PEM)
  servername: string; // the host name on the server's certificate
}

export interface ConnectionConfig {
  host: string;
  port: number;
  tls?: TlsConfig;
  user: string;
  database: string;
  tunnel?: TunnelConfig;
  maxExecutionMs: number;
  rowCap: number;
  /** Tables big enough that a query on them without a filter earns a warning. */
  largeTables: string[];
}

export interface Config {
  connections: Record<string, ConnectionConfig>;
  ui: { port: number };
  dataDir: string;
  /** Result rows older than this many days are dropped; summaries and plans stay. */
  retention: { rowsDays: number };
}

export const DEFAULT_DATA_DIR = join(homedir(), '.query-gate');
const DEFAULT_PORT = 4480;
const DEFAULT_MAX_EXECUTION_MS = 60_000;
const DEFAULT_ROW_CAP = 5000;
const DEFAULT_ROWS_DAYS = 30;

export function configPath(explicit?: string): string {
  return resolve(
    explicit ?? process.env.QUERY_GATE_CONFIG ?? join(DEFAULT_DATA_DIR, 'config.json'),
  );
}

export function loadConfig(explicit?: string): Config {
  const path = configPath(explicit);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    throw new Error(`Cannot read config ${path}: ${(err as Error).message}`, { cause: err });
  }
  return parseConfig(raw, path);
}

export function parseConfig(raw: unknown, source = 'config'): Config {
  const fail = (msg: string): never => {
    throw new Error(`${source}: ${msg}`);
  };
  if (!isObject(raw)) fail('must be a JSON object');
  const obj = raw as Record<string, unknown>;
  const conns = obj.connections;
  if (!isObject(conns) || Object.keys(conns).length === 0)
    fail('"connections" must name at least one connection');

  const connections: Record<string, ConnectionConfig> = {};
  for (const [name, value] of Object.entries(conns as Record<string, unknown>)) {
    if (!/^[a-z0-9][a-z0-9_-]*$/i.test(name))
      fail(`connection name "${name}" may only use letters, digits, "-" and "_"`);
    if (!isObject(value)) fail(`connection "${name}" must be an object`);
    const c = value as Record<string, unknown>;
    // The password is typed into the page and only ever held in memory.
    for (const key of Object.keys(c)) {
      if (/pass(word)?|secret|token/i.test(key))
        fail(`connection "${name}" has "${key}": passwords never go in the config`);
    }
    const str = (k: string): string =>
      typeof c[k] === 'string' && c[k] !== ''
        ? (c[k] as string)
        : fail(`connection "${name}" needs "${k}"`);
    const num = (k: string, dflt: number): number => {
      if (c[k] === undefined) return dflt;
      return Number.isInteger(c[k]) && (c[k] as number) > 0
        ? (c[k] as number)
        : fail(`connection "${name}": "${k}" must be a positive integer`);
    };
    const strings = (k: string): string[] => {
      if (c[k] === undefined) return [];
      const v = c[k];
      return Array.isArray(v) && v.every(x => typeof x === 'string' && x !== '')
        ? (v as string[])
        : fail(`connection "${name}": "${k}" must be a list of names`);
    };
    let tunnel: TunnelConfig | undefined;
    if (c.tunnel !== undefined) {
      const t = c.tunnel as Record<string, unknown>;
      const cmd = isObject(t) ? t.command : undefined;
      if (
        !Array.isArray(cmd) ||
        cmd.length === 0 ||
        !cmd.every(p => typeof p === 'string' && p !== '')
      ) {
        fail(`connection "${name}": "tunnel.command" must be a non-empty array of strings`);
      }
      tunnel = { command: cmd as string[] };
    }
    let tls: TlsConfig | undefined;
    if (c.tls !== undefined) {
      const t = isObject(c.tls) ? c.tls : {};
      if (
        typeof t.ca !== 'string' ||
        t.ca === '' ||
        typeof t.servername !== 'string' ||
        t.servername === ''
      ) {
        fail(
          `connection "${name}": "tls" needs { "ca": "<CA bundle path>", "servername": "<host on the server's certificate>" }`,
        );
      }
      tls = { ca: expandHome(t.ca as string), servername: t.servername as string };
    }
    connections[name] = {
      host: str('host'),
      port: num('port', 3306),
      tls,
      user: str('user'),
      database: str('database'),
      tunnel,
      maxExecutionMs: num('maxExecutionMs', DEFAULT_MAX_EXECUTION_MS),
      rowCap: num('rowCap', DEFAULT_ROW_CAP),
      largeTables: strings('largeTables'),
    };
  }

  const ui = isObject(obj.ui) ? (obj.ui as Record<string, unknown>) : {};
  const port = ui.port === undefined ? DEFAULT_PORT : ui.port;
  if (!Number.isInteger(port) || (port as number) < 1 || (port as number) > 65_535)
    fail('"ui.port" must be a port number');

  const dataDir =
    typeof obj.dataDir === 'string' && obj.dataDir !== ''
      ? expandHome(obj.dataDir)
      : DEFAULT_DATA_DIR;
  const retention = isObject(obj.retention) ? obj.retention : {};
  const rowsDays = retention.rowsDays === undefined ? DEFAULT_ROWS_DAYS : retention.rowsDays;
  if (!Number.isInteger(rowsDays) || (rowsDays as number) < 1)
    fail('"retention.rowsDays" must be a whole number of days, 1 or more');
  return {
    connections,
    ui: { port: port as number },
    dataDir,
    retention: { rowsDays: rowsDays as number },
  };
}

function expandHome(path: string): string {
  return resolve(path.startsWith('~/') ? join(homedir(), path.slice(2)) : path);
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
