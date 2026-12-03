import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Config } from '../core/config.js';
import { checkStatement, statementKind } from '../core/guard.js';
import { lintStatement } from '../core/lint.js';
import { propose } from '../core/propose.js';
import {
  emptyResult,
  OUTCOMES,
  requestHash,
  type Batch,
  type QueryRequest,
  type Run,
  type Store,
} from '../core/store.js';
import { Approvals } from './approvals.js';
import {
  CredentialStore,
  KeychainSealKey,
  type CredentialState,
  type SealKeySource,
  type StoredCredential,
} from './credential.js';
import type { DbRunner } from './runner.js';
import { WebAuthnVerifier, type Verifier } from './webauthn.js';

const PUBLIC_DIR = resolve(import.meta.dirname, 'public');
const STATIC: Record<string, { file: string; type: string }> = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/app.css': { file: 'app.css', type: 'text/css; charset=utf-8' },
};
// Shoelace's own self-contained build: the page serves it, as its policy allows no other origin.
const SHOELACE_DIR = resolve(
  dirname(fileURLToPath(import.meta.resolve('@shoelace-style/shoelace'))),
  '..',
  'cdn',
);
const VENDOR_TYPES: Record<string, string> = {
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
};
const CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self'",
  // Shoelace fetches its built-in icons as data: URLs, which can carry nothing out.
  "connect-src 'self' data:",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');
const COOKIE = 'qg_session';
const RECENTLY_DONE_MS = 30 * 60_000;

export interface ServerDeps {
  config: Config;
  store: Store;
  runner: DbRunner;
  verifier?: Verifier;
  credentials?: CredentialStore;
  sealKey?: SealKeySource;
  /** Read the page's files again on every request. Off: read once, at startup. */
  devBundle?: boolean;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

type Shown = { id?: unknown; hash?: unknown }[];

/**
 * The page server. It is the only process with a database connection. Every query run needs:
 * the browser session that typed the password, a Touch ID approval of the batch bound to the
 * SQL shown, and a Confirm click on that query.
 */
export function buildServer(deps: ServerDeps): FastifyInstance {
  const { config, store, runner } = deps;
  const port = config.ui.port;
  const origin = `http://localhost:${port}`;
  const verifier = deps.verifier ?? new WebAuthnVerifier(origin);
  const credentials =
    deps.credentials ?? new CredentialStore(join(config.dataDir, 'credential.json'));
  const sealSource = deps.sealKey ?? new KeychainSealKey();
  const approvals = new Approvals();
  // Outside development every file the page loads is read once, at startup, so editing the
  // installed files can't change what a running gate shows.
  const bundle = deps.devBundle ? undefined : pageScript();
  const assets = deps.devBundle ? undefined : pageAssets();

  // Held only while connected, and dropped on Stop.
  let sessionToken: string | null = null;
  let seal: Buffer | null = null;
  let credential: CredentialState | null = null;
  let registrationChallenge: string | null = null;

  const app = Fastify({ logger: false, bodyLimit: 1024 * 1024 });
  const listeners = new Set<FastifyReply>();
  const notify = () => {
    for (const reply of listeners) reply.raw.write('data: change\n\n');
  };
  runner.onChange(notify);
  let lastVersion = store.dataVersion();
  const poll = setInterval(() => {
    const v = store.dataVersion();
    if (v !== lastVersion) {
      lastVersion = v;
      notify();
    }
  }, 700);
  app.addHook('onClose', async () => {
    clearInterval(poll);
    for (const reply of listeners) reply.raw.end();
  });

  app.addHook('onRequest', async (req, reply) => {
    // Only http://localhost:<port>: WebAuthn needs one fixed origin, and this blocks DNS rebinding.
    if (req.headers.host !== `localhost:${port}`) {
      return reply.code(421).type('text/plain').send(`Open ${origin}/ instead.`);
    }
    reply.header('Content-Security-Policy', CSP);
    reply.header('X-Frame-Options', 'DENY');
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Cross-Origin-Resource-Policy', 'same-origin');
    reply.header('Referrer-Policy', 'no-referrer');
    reply.header('Cache-Control', 'no-store');
    if (req.method !== 'GET') {
      if (req.headers.origin !== origin) return reply.code(403).send({ error: 'Wrong origin.' });
      if (req.url !== '/api/connect' && !hasSession(req)) {
        return reply.code(401).send({ error: 'Connect from this page first.' });
      }
    }
  });

  app.setErrorHandler((err, _req, reply) => {
    const status =
      err instanceof HttpError ? err.status : ((err as { statusCode?: number }).statusCode ?? 500);
    void reply.code(status).send({ error: (err as Error).message });
  });

  function hasSession(req: FastifyRequest): boolean {
    if (!sessionToken) return false;
    const got = parseCookies(req.headers.cookie)[COOKIE];
    if (!got) return false;
    const a = Buffer.from(got);
    const b = Buffer.from(sessionToken);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  for (const [path, asset] of Object.entries(STATIC)) {
    app.get(path, async (_req, reply) =>
      reply.type(asset.type).send(assets?.get(path) ?? readFileSync(join(PUBLIC_DIR, asset.file))),
    );
  }

  app.get('/app.js', async (_req, reply) =>
    reply.type('text/javascript; charset=utf-8').send(await (bundle ?? liveBundle())),
  );

  app.get<{ Params: { '*': string } }>('/vendor/shoelace/*', async (req, reply) => {
    const path = `/vendor/shoelace/${req.params['*']}`;
    const body = (assets ?? vendorFiles()).get(path);
    const type = VENDOR_TYPES[extname(path)];
    if (!body || !type) throw new HttpError(404, 'Not found.');
    return reply.type(type).send(body);
  });

  app.get('/api/events', (req, reply) => {
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
    });
    reply.raw.write('data: hello\n\n');
    listeners.add(reply);
    req.raw.on('close', () => listeners.delete(reply));
  });

  app.get('/api/state', async req => {
    const status = runner.status();
    // A batch that just finished stays with the open ones for a while, so its results don't jump
    // out of sight the moment its last query ends.
    const since = Date.now() - RECENTLY_DONE_MS;
    const closed = store.closedBatches(30);
    const recent = closed.filter(b => b.closedAt !== null && Date.parse(b.closedAt) >= since);
    return {
      origin,
      connections: Object.entries(config.connections).map(([name, c]) => ({
        name,
        host: c.host,
        port: c.port,
        user: c.user,
        database: c.database,
        hasTunnel: Boolean(c.tunnel),
        maxExecutionMs: c.maxExecutionMs,
        rowCap: c.rowCap,
      })),
      runner: status,
      session: hasSession(req),
      credential: credential?.state ?? null,
      credentialProblem: credential?.state === 'unavailable' ? credential.reason : null,
      batches: [...store.openBatches(), ...recent.toReversed()].map(b => batchView(b)),
      history: closed.filter(b => !recent.includes(b)).map(b => batchView(b)),
    };
  });

  app.get<{ Querystring: { q?: string; connection?: string; since?: string } }>(
    '/api/history',
    async req => {
      const { q, connection, since } = req.query;
      return store.history({ text: q, connection, since }, 50).map(r => ({
        ...r,
        lastRun: summary(store.latestRun(r.id)),
      }));
    },
  );

  app.get<{ Params: { id: string } }>('/api/runs/:id', async req => {
    const run = store.getRun(Number(req.params.id));
    if (!run) throw new HttpError(404, 'No such run.');
    return run;
  });

  app.post<{ Body: { connection?: string; password?: string } }>(
    '/api/connect',
    async (req, reply) => {
      const { connection, password } = req.body ?? {};
      if (!connection || typeof password !== 'string' || password === '')
        throw new HttpError(400, 'Pick a connection and type the password.');
      // The current session and connection stay until the new one has proved the password.
      try {
        await runner.connect(connection, password);
      } finally {
        notify();
      }
      // A new connect starts a new session: nothing from an earlier one carries over.
      resetSession();
      try {
        // Reading the Keychain item asks the person to allow it.
        seal = await sealSource.key();
        credential = credentials.load(seal);
      } catch (err) {
        credential = { state: 'unavailable', reason: (err as Error).message };
      }
      sessionToken = randomBytes(32).toString('base64url');
      void reply.header(
        'Set-Cookie',
        `${COOKIE}=${sessionToken}; HttpOnly; SameSite=Strict; Path=/`,
      );
      notify();
      return { ok: true, credential: credential.state };
    },
  );

  app.post('/api/reconnect', async () => {
    try {
      await runner.reconnect();
    } finally {
      notify();
    }
    return { ok: true };
  });

  app.post('/api/stop', async (_req, reply) => {
    await runner.stop();
    resetSession();
    void reply.header('Set-Cookie', `${COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`);
    notify();
    return { ok: true };
  });

  app.post<{ Body: { password?: string } }>('/api/webauthn/register-options', async req => {
    if (credential?.state === 'valid')
      throw new HttpError(409, 'A Touch ID key is already registered.');
    // A new key needs the password again: a browser driven by something else doesn't know it.
    if (!seal) throw new HttpError(409, "query-gate couldn't read its key from the Keychain.");
    const password = req.body?.password;
    if (typeof password !== 'string' || !runner.passwordMatches(password))
      throw new HttpError(403, "That isn't the database password.");
    const { options, challenge } = await verifier.registrationOptions();
    registrationChallenge = challenge;
    return options;
  });

  app.post<{ Body: { response?: unknown } }>('/api/webauthn/register', async req => {
    const challenge = registrationChallenge;
    registrationChallenge = null;
    if (!challenge || !seal) throw new HttpError(400, 'Start the registration again.');
    const cred = await verifier.verifyRegistration(req.body?.response, challenge);
    if (!cred) throw new HttpError(400, 'Touch ID registration failed.');
    credentials.save(cred, seal);
    credential = { state: 'valid', credential: cred };
    notify();
    return { ok: true };
  });

  app.post<{ Params: { id: string }; Body: { shown?: Shown } }>(
    '/api/batches/:id/approve-options',
    async req => {
      const batch = openBatch(Number(req.params.id));
      const cred = validCredential();
      const pending = pendingHashes(batch.id);
      if (pending.length === 0)
        throw new HttpError(409, 'Nothing in this batch is waiting to run.');
      // The approval covers what the page showed, so it must still be what the store holds.
      const shown = Array.isArray(req.body?.shown) ? req.body.shown : [];
      const same =
        shown.length === pending.length &&
        pending.every(p => shown.some(s => s.id === p.id && s.hash === p.hash));
      if (!same)
        throw new HttpError(409, 'The batch changed since the page showed it. Look at it again.');
      const { options, challenge } = await verifier.authenticationOptions(cred);
      approvals.begin(batch.id, challenge, pending);
      return options;
    },
  );

  app.post<{ Params: { id: string }; Body: { response?: unknown } }>(
    '/api/batches/:id/approve',
    async req => {
      const batch = openBatch(Number(req.params.id));
      const cred = validCredential();
      const shown = approvals.takeChallenge(batch.id);
      if (!shown) throw new HttpError(400, 'The approval expired. Approve again.');
      const { verified, newCounter } = await verifier.verifyAuthentication(
        req.body?.response,
        shown.challenge,
        cred,
      );
      if (!verified) throw new HttpError(403, 'Touch ID check failed.');
      cred.counter = newCounter;
      credentials.updateCounter(newCounter);
      const problem = approvals.grant(batch.id, shown.hashes, pendingHashes(batch.id));
      if (problem) throw new HttpError(409, problem);
      notify();
      return { ok: true };
    },
  );

  app.post<{ Params: { id: string }; Body: { hash?: string } }>(
    '/api/requests/:id/run',
    async (req, reply) => {
      const request = mustRequest(Number(req.params.id));
      const batch = openBatch(request.batchId);
      if (request.status !== 'pending')
        throw new HttpError(409, `This query is ${request.status}.`);
      // Hash what is about to run, and check it is what the page showed and the approval covers.
      const hash = requestHash(request);
      if (req.body?.hash !== hash)
        throw new HttpError(409, 'This query changed since the page showed it. Look at it again.');
      const why = approvals.check(batch.id, request.id, hash);
      if (why) throw new HttpError(403, why);
      // The store can be written by other processes, so check the SQL again right before it runs.
      const check = checkStatement(request.sql);
      if (!check.ok) throw new HttpError(403, check.reason);
      const next = nextRunnable(batch.id);
      if (next?.id !== request.id)
        throw new HttpError(
          409,
          'Queries in a batch run in order: confirm the earlier one first, or skip it.',
        );
      const status = runner.status();
      if (status.state !== 'connected' || status.connection !== request.connection) {
        throw new HttpError(409, `Connect to "${request.connection}" first.`);
      }
      if (status.busy) throw new HttpError(409, 'Another query is running.');
      if (!store.markRunning(request.id, request.sql))
        throw new HttpError(409, 'This query changed state. Reload.');
      notify();
      const startedAt = new Date().toISOString();
      void runner
        .run(request.sql)
        .then(result => store.recordRun(request.id, startedAt, result))
        .catch((err: Error) =>
          store.recordRun(request.id, startedAt, emptyResult('failed', err.message)),
        )
        .finally(() => {
          if (store.getBatch(batch.id)?.status === 'closed') approvals.clear(batch.id);
          notify();
        })
        // Recording failed twice (the store locked, or the row gone): keep the server up.
        .catch((err: Error) =>
          console.error(
            `query-gate: couldn't record the result of query ${request.id}: ${err.message}`,
          ),
        );
      return reply.code(202).send({ ok: true });
    },
  );

  app.post<{ Params: { id: string } }>('/api/requests/:id/cancel', async req => {
    const request = mustRequest(Number(req.params.id));
    if (request.status !== 'running') throw new HttpError(409, "This query isn't running.");
    return { ok: await runner.cancel() };
  });

  app.post<{ Params: { id: string }; Body: { outcome?: string } }>(
    '/api/requests/:id/skip',
    async req => {
      const request = mustRequest(Number(req.params.id));
      // With an outcome, a data question answered without running it.
      const given = req.body?.outcome;
      const outcome = given === undefined ? null : OUTCOMES.find(o => o === given);
      if (outcome === undefined)
        throw new HttpError(400, `outcome must be one of ${OUTCOMES.join(', ')}.`);
      store.skip(request.id, outcome);
      if (store.getBatch(request.batchId)?.status === 'closed') approvals.clear(request.batchId);
      notify();
      return { ok: true };
    },
  );

  // Queues an earlier query again as a new batch: it still needs approving and confirming.
  app.post<{ Params: { id: string } }>('/api/requests/:id/again', async req => {
    const r = mustRequest(Number(req.params.id));
    const res = propose(store, config, {
      batchTitle: `Again: ${r.title}`,
      origin: { tool: 'page', again: r.id },
      requests: [
        {
          sql: r.sql,
          title: r.title,
          connection: r.connection,
          purpose: r.purpose ?? undefined,
          means: r.means ?? undefined,
          source: r.source ?? undefined,
          tags: r.tags,
        },
      ],
    });
    notify();
    return res;
  });

  app.post<{ Params: { id: string } }>('/api/batches/:id/skip-rest', async req => {
    const batch = openBatch(Number(req.params.id));
    for (const r of store.batchRequests(batch.id)) if (r.status === 'pending') store.skip(r.id);
    if (store.getBatch(batch.id)?.status === 'closed') approvals.clear(batch.id);
    notify();
    return { ok: true };
  });

  app.post<{ Params: { id: string }; Body: { comment?: string } }>(
    '/api/requests/:id/comment',
    async req => {
      const request = mustRequest(Number(req.params.id));
      store.setComment(request.id, String(req.body?.comment ?? '').slice(0, 4000));
      notify();
      return { ok: true };
    },
  );

  app.post<{ Params: { id: string }; Body: { note?: string } }>('/api/runs/:id/note', async req => {
    const run = store.getRun(Number(req.params.id));
    if (!run) throw new HttpError(404, 'No such run.');
    store.setNote(run.id, String(req.body?.note ?? '').slice(0, 4000));
    notify();
    return { ok: true };
  });

  function resetSession(): void {
    sessionToken = null;
    seal = null;
    credential = null;
    registrationChallenge = null;
    approvals.clearAll();
  }

  function pendingHashes(batchId: number) {
    return store
      .batchRequests(batchId)
      .filter(r => r.status === 'pending')
      .map(r => ({ id: r.id, hash: requestHash(r) }));
  }

  function validCredential(): StoredCredential {
    if (credential?.state !== 'valid') throw new HttpError(409, 'Register a Touch ID key first.');
    return credential.credential;
  }

  function openBatch(id: number): Batch {
    const batch = store.getBatch(id);
    if (!batch) throw new HttpError(404, 'No such batch.');
    if (batch.status !== 'open') throw new HttpError(409, 'This batch is closed.');
    return batch;
  }

  function mustRequest(id: number): QueryRequest {
    const r = store.getRequest(id);
    if (!r) throw new HttpError(404, 'No such query.');
    return r;
  }

  function nextRunnable(batchId: number): QueryRequest | undefined {
    const first = store
      .batchRequests(batchId)
      .find(r => r.status === 'pending' || r.status === 'running');
    return first?.status === 'pending' ? first : undefined;
  }

  function batchView(b: Batch) {
    const next = b.status === 'open' ? nextRunnable(b.id) : undefined;
    const pending = pendingHashes(b.id);
    return {
      ...b,
      approved: approvals.isApproved(b.id),
      // Something waiting isn't covered: new, changed, or never approved.
      needsApproval: pending.some(p => !approvals.covers(b.id, p.id, p.hash)),
      requests: store.batchRequests(b.id).map(r => ({
        ...r,
        // From the SQL itself, so the "runs the query" badge can't be hidden by a store write.
        kind: statementKind(r.sql) ?? 'select',
        lint: lintStatement(r.sql, config.connections[r.connection]),
        hash: requestHash(r),
        approved: approvals.covers(b.id, r.id, requestHash(r)),
        next: next?.id === r.id,
        lastRun: summary(store.latestRun(r.id)),
      })),
    };
  }

  return app;
}

/** Shoelace's themes and icons: the only parts of its build the page loads by URL. */
function vendorFiles(): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  for (const dir of ['themes', 'assets/icons']) {
    for (const name of readdirSync(join(SHOELACE_DIR, dir))) {
      if (VENDOR_TYPES[extname(name)])
        files.set(`/vendor/shoelace/${dir}/${name}`, readFileSync(join(SHOELACE_DIR, dir, name)));
    }
  }
  return files;
}

/** Every file the page loads by URL, keyed by its path. */
function pageAssets(): Map<string, Buffer> {
  const files = vendorFiles();
  for (const [path, asset] of Object.entries(STATIC))
    files.set(path, readFileSync(join(PUBLIC_DIR, asset.file)));
  return files;
}

/** The page's script: the one compiled into the build, or bundled from the sources once. */
function pageScript(): Promise<string> {
  const built = join(PUBLIC_DIR, 'app.js');
  return existsSync(built) ? Promise.resolve(readFileSync(built, 'utf8')) : liveBundle();
}

/** Bundled from the sources; only a checkout has them, and esbuild with them. */
async function liveBundle(): Promise<string> {
  const { clientBundle } = await import('./bundle.js');
  return clientBundle();
}

function summary(run: Run | undefined) {
  if (!run) return null;
  const { rows: _rows, ...rest } = run;
  return rest;
}

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header ?? '').split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0) out[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
  }
  return out;
}
