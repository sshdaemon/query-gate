// The agent's side of query-gate. It can queue, change, withdraw and read queries, and wait for
// results, all through the history store. It has no database driver and no credentials, and it
// imports nothing from the page server: running a query is the page's alone.
import { McpServer } from '@modelcontextprotocol/server';
import { createRequire } from 'node:module';
import { z } from 'zod';
import type { Config } from '../core/config.js';
import { lintStatement } from '../core/lint.js';
import { propose, updateSql } from '../core/propose.js';
import type { QueryRequest, Store } from '../core/store.js';
import { renderFact, renderSummary } from './render.js';
import { requestView, resultView } from './views.js';

// One version: package.json's, the same from src/ and dist/.
const VERSION = (createRequire(import.meta.url)('../../package.json') as { version: string })
  .version;
const WAIT_DEFAULT_S = 600;
const WAIT_MAX_S = 1800;
const POLL_MS = 400;
/** How often a wait checks that the page is still up. */
const PAGE_CHECK_MS = 30_000;
const PAGE_DOWN_NEXT =
  "The page isn't running, so nobody can approve or run anything. Ask the person to start it (query-gate ui) and say when it's up, then call wait_result.";
const OPEN = new Set(['pending', 'running']);

const INSTRUCTIONS = `Queue SQL for a person to run against a database: you never run it yourself.
propose queues a batch; the person reads each query on the query-gate page, approves the batch with
Touch ID and confirms each query in order. If propose or wait_result says the page isn't running,
ask the person to start it (query-gate ui) before waiting. Otherwise call wait_result right after proposing: it returns as
soon as a query in scope finishes, is skipped, gets a comment, or the person stops it. Read the
result, then change what is still pending (update), add to the batch (propose with batch_id), stop
the plan (withdraw) or conclude. Only single read-only statements are accepted. Write literal values,
never SET @var. Use render for anything that leaves this tool (logs, docs, pull requests): it gives
counts, timings and plans, never rows.`;

type Text = { content: { type: 'text'; text: string }[]; isError?: boolean };

const ok = (data: unknown): Text => ({
  content: [
    { type: 'text', text: typeof data === 'string' ? data : JSON.stringify(data, null, 2) },
  ],
});
const fail = (message: string): Text => ({
  content: [{ type: 'text', text: message }],
  isError: true,
});

export function buildMcpServer(config: Config, store: Store): McpServer {
  const server = new McpServer(
    { name: 'query-gate', version: VERSION },
    { capabilities: { tools: {} }, instructions: INSTRUCTIONS },
  );
  const page = `http://localhost:${config.ui.port}/`;
  const connections = Object.keys(config.connections);
  // What this session was last told about each query, so news between two waits isn't lost.
  const reported = new Map<number, string>();

  const tool = <S extends z.ZodObject>(
    name: string,
    meta: { title: string; description: string; readOnly?: boolean },
    input: S,
    run: (args: z.infer<S>, signal: AbortSignal) => Text | Promise<Text>,
  ) => {
    // The SDK's generic callback types don't accept a schema-generic wrapper.
    const register = server.registerTool.bind(server) as (
      n: string,
      c: unknown,
      cb: (a: z.infer<S>, ctx: { mcpReq: { signal: AbortSignal } }) => Promise<Text>,
    ) => unknown;
    register(
      name,
      {
        title: meta.title,
        description: meta.description,
        inputSchema: input,
        annotations: { readOnlyHint: meta.readOnly ?? false },
      },
      async (args, ctx) => {
        try {
          return await run(args, ctx.mcpReq.signal);
        } catch (e) {
          return fail(e instanceof Error ? e.message : String(e));
        }
      },
    );
  };

  const query = z.object({
    sql: z.string().min(1).describe('One read-only statement, with literal values.'),
    title: z.string().min(1).max(200).describe('What it is, in a few words.'),
    connection: z
      .enum(connections as [string, ...string[]])
      .optional()
      .describe(`Which database. Needed when there is more than one: ${connections.join(', ')}.`),
    purpose: z.string().max(2000).optional().describe('Why it is asked.'),
    means: z.string().max(2000).optional().describe('What each possible result would mean.'),
    source: z
      .enum(['captured', 'draft'])
      .optional()
      .describe('captured: the SQL the code generates; draft: written by hand.'),
    tags: z.array(z.string().max(80)).max(20).optional().describe('Search words, such as a theme.'),
  });

  tool(
    'propose',
    {
      title: 'Queue queries for approval',
      description:
        'Queues one or more queries as a batch, in order (or adds them to an open batch). Nothing runs until the person approves the batch and confirms each query on the page. Every query is checked first; if one is refused, nothing is queued.',
    },
    z.object({
      requests: z.array(query).min(1).max(50),
      batch_id: z
        .number()
        .int()
        .optional()
        .describe('Add to this open batch instead of a new one.'),
      batch_title: z.string().max(200).optional().describe('Title of a new batch.'),
      origin: z
        .record(z.string(), z.union([z.string(), z.number()]))
        .optional()
        .describe('Who asks, such as { tool, ticket, finding, ledger }.'),
    }),
    async args => {
      const res = propose(store, config, {
        batchId: args.batch_id,
        batchTitle: args.batch_title,
        origin: args.origin,
        requests: args.requests,
      });
      // Warnings don't stop anything: the person sees them on the page too.
      const warnings = res.requestIds
        .map(id => store.mustGetRequest(id))
        .map(r => ({ id: r.id, warnings: lintStatement(r.sql, config.connections[r.connection]) }))
        .filter(w => w.warnings.length > 0);
      const pageRunning = await isPageUp(page);
      return ok({
        ...res,
        ...(warnings.length > 0 ? { warnings } : {}),
        page,
        pageRunning,
        next: pageRunning ? 'Call wait_result with this batch_id.' : PAGE_DOWN_NEXT,
      });
    },
  );

  tool(
    'update',
    {
      title: 'Change a waiting query',
      description:
        "Replaces the SQL of a query that hasn't run. If its batch was approved, the person has to approve it again.",
    },
    z.object({ id: z.number().int(), sql: z.string().min(1) }),
    args => ok(requestView(store, updateSql(store, args.id, args.sql))),
  );

  tool(
    'withdraw',
    {
      title: 'Withdraw waiting queries',
      description:
        'Withdraws queries that have not run: the given ids, or everything waiting in a batch.',
    },
    z.object({ ids: z.array(z.number().int()).optional(), batch_id: z.number().int().optional() }),
    args => {
      const ids = [...(args.ids ?? [])];
      if (args.batch_id !== undefined)
        ids.push(...store.batchRequests(args.batch_id).map(r => r.id));
      if (ids.length === 0) return fail('Give ids or a batch_id.');
      const withdrawn = store.withdraw(ids);
      // The agent did this itself: it isn't news for wait_result.
      for (const id of withdrawn) reported.set(id, fingerprint(store, store.mustGetRequest(id)));
      return ok({ withdrawn });
    },
  );

  tool(
    'wait_result',
    {
      title: 'Wait for the person',
      description:
        "Returns what changed in scope since this session last heard about it, from a wait or get_result (a query finished, was answered without running, was skipped or withdrawn, or got a comment or note), with its result, as soon as there is any: at once if something changed between calls. A query only starting to run isn't news. Returns at once when nothing in scope is open and nothing is new. On timeout it says what is still waiting: call it again.",
      readOnly: true,
    },
    z.object({
      ids: z.array(z.number().int()).optional(),
      batch_id: z.number().int().optional(),
      timeout_seconds: z.number().int().min(1).max(WAIT_MAX_S).optional(),
    }),
    async (args, signal) => {
      const scope = () => inScope(store, args.ids, args.batch_id);
      if (scope().length === 0) return fail('Give ids or a batch_id that exist.');
      const news = () => {
        const now = scope();
        const changed = now.filter(
          r => (reported.get(r.id) ?? UNTOUCHED) !== fingerprint(store, r),
        );
        if (changed.length === 0 && now.some(r => OPEN.has(r.status))) return undefined;
        // A cancelled call's answer is never delivered, so it must not count as told.
        if (signal.aborted) return undefined;
        for (const r of changed) reported.set(r.id, fingerprint(store, r));
        return waitAnswer(store, now, changed, page);
      };
      const deadline = Date.now() + (args.timeout_seconds ?? WAIT_DEFAULT_S) * 1000;
      let version: number | undefined;
      let pageCheckedAt = 0;
      while (Date.now() < deadline && !signal.aborted) {
        const v = store.dataVersion();
        if (v !== version) {
          version = v;
          const answer = news();
          if (answer) return ok(answer);
        }
        // Nothing can change while the page is down: say so instead of waiting out the timeout.
        if (Date.now() - pageCheckedAt >= PAGE_CHECK_MS) {
          pageCheckedAt = Date.now();
          if (!(await isPageUp(page))) {
            return ok({
              status: 'page not running',
              waiting: openOf(scope()),
              page,
              next: PAGE_DOWN_NEXT,
            });
          }
        }
        await new Promise(resolve => setTimeout(resolve, POLL_MS));
      }
      return ok({
        status: 'still waiting',
        waiting: openOf(scope()),
        page,
        next: 'Call wait_result again, or withdraw what is no longer needed.',
      });
    },
  );

  tool(
    'get_result',
    {
      title: 'Read a result',
      description: "A query's latest result: rows from offset (cells capped), or the plan as text.",
      readOnly: true,
    },
    z.object({
      id: z.number().int(),
      offset: z.number().int().min(0).optional(),
      limit: z.number().int().min(1).max(500).optional(),
    }),
    args => {
      const r = store.mustGetRequest(args.id);
      // Read now, so a later wait doesn't report it again.
      reported.set(r.id, fingerprint(store, r));
      const run = store.latestRun(r.id);
      if (!run) return ok({ ...requestView(store, r), result: null });
      return ok({
        ...requestView(store, r, false),
        result: resultView(run, args.offset ?? 0, args.limit ?? 50),
      });
    },
  );

  tool(
    'list',
    {
      title: 'List queries',
      description:
        'Queries, newest first, by status, batch, or a value in their origin (a ticket, say).',
      readOnly: true,
    },
    z.object({
      status: z
        .enum(['pending', 'running', 'done', 'failed', 'cancelled', 'skipped', 'withdrawn'])
        .optional(),
      batch_id: z.number().int().optional(),
      origin: z.string().max(200).optional(),
      limit: z.number().int().min(1).max(200).optional(),
    }),
    args =>
      ok(
        store
          .listRequests(
            { status: args.status, batchId: args.batch_id, origin: args.origin },
            args.limit ?? 30,
          )
          .map(r => requestView(store, r, false)),
      ),
  );

  tool(
    'search_history',
    {
      title: 'Search earlier queries',
      description:
        'Queries whose SQL, title, purpose, tags, origin, comment or notes mention every word given, newest first, with their latest result summary.',
      readOnly: true,
    },
    z.object({
      text: z.string().trim().min(1).max(500),
      limit: z.number().int().min(1).max(100).optional(),
    }),
    args =>
      ok(store.history({ text: args.text }, args.limit ?? 20).map(r => requestView(store, r))),
  );

  tool(
    'render',
    {
      title: 'Text to use elsewhere',
      description:
        "Markdown about a query's latest result for logs, docs and pull requests: summary (counts, timing, a short plan) or fact (one row: | date | question | result | asked in |). Never rows.",
      readOnly: true,
    },
    z.object({ id: z.number().int(), kind: z.enum(['summary', 'fact']) }),
    args => {
      const r = store.mustGetRequest(args.id);
      const run = store.latestRun(r.id);
      if (!run) return fail(`Query ${r.id} has no result yet.`);
      return ok(args.kind === 'fact' ? renderFact(r, run) : renderSummary(r, run));
    },
  );

  return server;
}

function inScope(
  store: Store,
  ids: number[] | undefined,
  batchId: number | undefined,
): QueryRequest[] {
  const byId = (ids ?? [])
    .map(id => store.getRequest(id))
    .filter((r): r is QueryRequest => Boolean(r));
  const byBatch = batchId === undefined ? [] : store.batchRequests(batchId);
  const seen = new Set<number>();
  return [...byId, ...byBatch].filter(r => !seen.has(r.id) && Boolean(seen.add(r.id)));
}

/** What the agent cares about: state (starting to run isn't news), comment, a new run, its note. */
function fingerprint(store: Store, r: QueryRequest): string {
  const run = store.latestRun(r.id);
  const state = r.status === 'running' ? 'pending' : r.status;
  return JSON.stringify([state, r.outcome, r.comment, run?.id ?? null, run?.note ?? null]);
}

/** Queries still waiting or running, as the agent sees them in a wait answer. */
function openOf(rs: QueryRequest[]) {
  return rs
    .filter(r => OPEN.has(r.status))
    .map(r => ({ id: r.id, title: r.title, status: r.status }));
}

/** A query as proposed: nothing has happened to it yet. */
const UNTOUCHED = JSON.stringify(['pending', null, null, null, null]);

function waitAnswer(store: Store, all: QueryRequest[], changed: QueryRequest[], page: string) {
  return {
    changed: changed.map(r => {
      const run = store.latestRun(r.id);
      return { ...requestView(store, r, false), result: run ? resultView(run, 0, 20) : null };
    }),
    stillOpen: openOf(all),
    page,
  };
}

/** Whether the page server answers. Only a HEAD of the page: nothing is read or run. */
async function isPageUp(page: string): Promise<boolean> {
  try {
    await fetch(page, { method: 'HEAD', signal: AbortSignal.timeout(1000) });
    return true;
  } catch {
    return false;
  }
}
