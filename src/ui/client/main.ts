// The query-gate page: connect, see each proposed query, approve a batch with Touch ID, confirm
// each query, read its result. Refreshed by the server's change events.
import { setBasePath } from '@shoelace-style/shoelace/dist/utilities/base-path.js';
import '@shoelace-style/shoelace/dist/components/alert/alert.js';
import '@shoelace-style/shoelace/dist/components/badge/badge.js';
import '@shoelace-style/shoelace/dist/components/button/button.js';
import '@shoelace-style/shoelace/dist/components/card/card.js';
import '@shoelace-style/shoelace/dist/components/copy-button/copy-button.js';
import '@shoelace-style/shoelace/dist/components/details/details.js';
import '@shoelace-style/shoelace/dist/components/icon/icon.js';
import '@shoelace-style/shoelace/dist/components/input/input.js';
import '@shoelace-style/shoelace/dist/components/option/option.js';
import '@shoelace-style/shoelace/dist/components/select/select.js';
import '@shoelace-style/shoelace/dist/components/spinner/spinner.js';
import '@shoelace-style/shoelace/dist/components/tag/tag.js';
import '@shoelace-style/shoelace/dist/components/textarea/textarea.js';
import { html, LitElement, nothing } from 'lit';
import { formatSql, highlightSql } from './sql.js';
import {
  get,
  post,
  type Batch,
  type Found,
  type QueryRequest,
  type Run,
  type RunSummary,
  type State,
} from './api.js';
import { runBody, runMeta } from './result.js';
import { approveBatch, registerTouchId } from './touch-id.js';

setBasePath('/vendor/shoelace');

// Shoelace follows the system's light or dark scheme, as the page's own colours do.
const scheme = window.matchMedia('(prefers-color-scheme: dark)');
const applyScheme = () =>
  document.documentElement.classList.toggle('sl-theme-dark', scheme.matches);
applyScheme();
scheme.addEventListener('change', applyScheme);

const KIND_LABEL: Record<QueryRequest['kind'], string> = {
  select: 'SELECT',
  explain: 'EXPLAIN',
  'explain-analyze': 'EXPLAIN ANALYZE',
  show: 'SHOW',
  describe: 'DESCRIBE',
};

const STATUS_VARIANT: Record<QueryRequest['status'], string> = {
  pending: 'neutral',
  running: 'primary',
  done: 'success',
  failed: 'danger',
  cancelled: 'warning',
  skipped: 'neutral',
  withdrawn: 'neutral',
};

const originText = (origin: Record<string, unknown> | null) =>
  Object.entries(origin ?? {}).map(
    ([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`,
  );

class QgApp extends LitElement {
  static override properties = {
    state: { state: true },
    error: { state: true },
    pending: { state: true },
    runs: { state: true },
    found: { state: true },
    compare: { state: true },
  };

  declare state: State | undefined;
  declare error: string | null;
  /** History search results; null before the first search. */
  declare found: Found[] | null;
  /** Up to two runs side by side, with the title of the query each answered. */
  declare compare: { run: number; title: string }[];
  declare pending: string | null;
  declare runs: Map<number, Run>;
  private loadingRuns = new Set<number>();
  private events: EventSource | undefined;
  private seq = 0;

  constructor() {
    super();
    this.state = undefined;
    this.error = null;
    this.pending = null;
    this.runs = new Map();
    this.found = null;
    this.compare = [];
  }

  // Light DOM, so the page's stylesheet applies.
  protected override createRenderRoot() {
    return this;
  }

  override connectedCallback() {
    super.connectedCallback();
    void this.refresh();
    this.events = new EventSource('/api/events');
    this.events.addEventListener('message', () => void this.refresh());
    this.events.addEventListener('open', () =>
      document.querySelector('#live')?.classList.remove('paused'),
    );
    this.events.addEventListener('error', () =>
      document.querySelector('#live')?.classList.add('paused'),
    );
  }

  override disconnectedCallback() {
    this.events?.close();
    super.disconnectedCallback();
  }

  private async refresh() {
    const seq = ++this.seq;
    try {
      const state = await get<State>('/api/state');
      if (seq !== this.seq) return;
      this.state = state;
      // Results of open batches load straight away; earlier ones on request.
      for (const b of state.batches)
        for (const r of b.requests) if (r.lastRun) void this.loadRun(r.lastRun.id);
    } catch (e) {
      if (seq === this.seq) this.error = e instanceof Error ? e.message : String(e);
    }
  }

  private async loadRun(id: number) {
    if (this.runs.has(id) || this.loadingRuns.has(id)) return;
    this.loadingRuns.add(id);
    try {
      const run = await get<Run>(`/api/runs/${id}`);
      this.runs = new Map(this.runs).set(id, run);
    } finally {
      this.loadingRuns.delete(id);
    }
  }

  /** Runs one action at a time, and shows what went wrong. */
  private async act(name: string, fn: () => Promise<unknown>) {
    if (this.pending) return;
    this.pending = name;
    this.error = null;
    try {
      await fn();
    } catch (e) {
      this.error = e instanceof Error ? e.message : String(e);
    } finally {
      this.pending = null;
      await this.refresh();
    }
  }

  private onSubmit = (e: Event) => {
    e.preventDefault();
    this.connect();
  };

  private connect = () => {
    const input = this.querySelector<HTMLInputElement & { value: string }>('#password');
    const select = this.querySelector<HTMLElement & { value: string }>('#connection');
    const password = input?.value ?? '';
    const connection = select?.value ?? '';
    // The password goes to the page server once and isn't kept on the page.
    if (input) input.value = '';
    void this.act('connect', () => post('/api/connect', { connection, password }));
  };

  private register = () => {
    const input = this.querySelector<HTMLInputElement & { value: string }>('#register-password');
    const password = input?.value ?? '';
    if (input) input.value = '';
    void this.act('register', () => registerTouchId(password));
  };

  override render() {
    const s = this.state;
    if (!s) return html`<div class="loading">Loading…</div>`;
    return html`
      ${
        this.error
          ? html`<sl-alert
              variant="danger"
              open
              closable
              @sl-after-hide=${() => (this.error = null)}
            >
              <sl-icon slot="icon" name="exclamation-octagon"></sl-icon>${this.error}
            </sl-alert>`
          : nothing
      }
      ${this.connectionCard(s)} ${this.credentialAlert(s)} ${this.comparePanel()}
      <h2>Batches</h2>
      ${
        s.batches.length > 0
          ? s.batches.map(b => this.batchCard(s, b))
          : html`<div class="empty">
              Nothing is waiting. Queries an agent proposes show up here.
            </div>`
      }
      ${
        s.history.length > 0
          ? html`<sl-details class="more" summary=${`Earlier batches (${s.history.length})`}>
              ${s.history.map(b => this.batchCard(s, b))}
            </sl-details>`
          : nothing
      }
      <h2>History</h2>
      ${this.historyPanel(s)}
    `;
  }

  private search = () => {
    const value = (id: string) =>
      this.querySelector<HTMLElement & { value: string }>(id)?.value ?? '';
    const params = new URLSearchParams();
    for (const [key, id] of [
      ['q', '#h-text'],
      ['connection', '#h-conn'],
    ]) {
      const v = value(id!).trim();
      if (v) params.set(key!, v);
    }
    // The date picked is a local day; the store keeps UTC times, so send local midnight in UTC.
    const since = value('#h-since');
    if (since) params.set('since', new Date(`${since}T00:00`).toISOString());
    void this.act('search', async () => {
      this.found = await get<Found[]>(`/api/history?${params.toString()}`);
    });
  };

  private historyPanel(s: State) {
    return html`<form class="history-form" @submit=${(e: Event) => this.onSearch(e)}>
        <sl-input
          id="h-text"
          size="small"
          placeholder="Words in the SQL, title, tags or notes"
        ></sl-input>
        <sl-select id="h-conn" size="small" placeholder="Any connection" clearable>
          ${s.connections.map(c => html`<sl-option value=${c.name}>${c.name}</sl-option>`)}
        </sl-select>
        <sl-input id="h-since" size="small" type="date" title="Since"></sl-input>
        <sl-button size="small" type="submit" ?loading=${this.pending === 'search'}
          >Search</sl-button
        >
      </form>
      ${this.foundList(s)}`;
  }

  private onSearch(e: Event) {
    e.preventDefault();
    this.search();
  }

  private foundList(s: State) {
    if (this.found === null) return nothing;
    if (this.found.length === 0) return html`<div class="empty">Nothing matches.</div>`;
    return this.found.map(r => {
      return html`<section class=${`req found st-${r.status}`}>
        <div class="req-head">
          <strong>${r.title}</strong>
          <sl-tag size="small" variant=${STATUS_VARIANT[r.status]}>${r.status}</sl-tag>
          <sl-tag size="small">${r.connection}</sl-tag>
          <span class="muted small">${new Date(r.createdAt).toLocaleString('en-GB')}</span>
          ${r.tags.map(t => html`<sl-tag size="small" pill>${t}</sl-tag>`)}
          ${
            s.session
              ? html`<sl-button
                  size="small"
                  variant="text"
                  ?loading=${this.pending === `again-${r.id}`}
                  @click=${() => this.act(`again-${r.id}`, () => post(`/api/requests/${r.id}/again`))}
                  >Run again</sl-button
                >`
              : nothing
          }
        </div>
        ${r.purpose ? html`<p class="purpose">${r.purpose}</p>` : nothing}
        <pre class="sql">${highlightSql(formatSql(r.sql))}</pre>
        ${r.lastRun ? this.resultBlock(r.lastRun, r.title) : nothing}
      </section>`;
    });
  }

  /** A query's latest result: its summary, the rows or plan once loaded, and Compare. */
  private resultBlock(last: RunSummary, title: string, extra: unknown = nothing) {
    const run = this.runs.get(last.id);
    return html`<div class="result">
      ${runMeta(last)}
      ${
        run
          ? runBody(run)
          : html`<sl-button size="small" variant="text" @click=${() => this.loadRun(last.id)}
              >Show the result</sl-button
            >`
      }
      ${this.compareToggle(last.id, title)} ${extra}
    </div>`;
  }

  private compareToggle(run: number, title: string) {
    const on = this.compare.some(c => c.run === run);
    return html`<sl-button
      size="small"
      variant="text"
      @click=${() => this.toggleCompare(run, title)}
    >
      ${on ? 'Stop comparing' : 'Compare'}</sl-button
    >`;
  }

  private toggleCompare(run: number, title: string) {
    if (this.compare.some(c => c.run === run)) {
      this.compare = this.compare.filter(c => c.run !== run);
      return;
    }
    // Two at a time: a third replaces the older one.
    this.compare = [...this.compare, { run, title }].slice(-2);
    void this.loadRun(run);
  }

  private comparePanel() {
    if (this.compare.length === 0) return nothing;
    return html`<sl-card class="compare-card">
      <div class="card-head">
        <strong>Comparing</strong>
        <sl-button size="small" variant="text" @click=${() => (this.compare = [])}>Close</sl-button>
      </div>
      <div class="compare">
        ${this.compare.map(c => {
          const run = this.runs.get(c.run);
          return html`<div>
            <strong>${c.title}</strong>
            ${run ? html`${runMeta(run)} ${runBody(run)}` : html`<div class="muted small">Loading…</div>`}
          </div>`;
        })}
        ${this.compare.length === 1 ? html`<div class="muted small">Pick a second result to compare.</div>` : nothing}
      </div>
    </sl-card>`;
  }

  private connectionCard(s: State) {
    const r = s.runner;
    const mine = s.session && (r.state === 'connected' || r.state === 'lost');
    const conn = s.connections.find(c => c.name === r.connection);
    return html`<sl-card class="connection">
      ${
        mine && conn
          ? html`<div class="card-head">
              <div>
                <strong>${r.state === 'lost' ? 'Connection lost' : 'Connected'}</strong>
                <sl-tag size="small" variant=${r.state === 'lost' ? 'danger' : 'success'}
                  >${conn.name}</sl-tag
                >
                <span class="muted small mono"
                  >${conn.user}@${conn.host}:${conn.port}/${conn.database}</span
                >
              </div>
              <div class="right">
                ${
                  r.state === 'lost'
                    ? html`<sl-button
                        size="small"
                        ?loading=${this.pending === 'reconnect'}
                        @click=${() => this.act('reconnect', () => post('/api/reconnect'))}
                        >Reconnect</sl-button
                      >`
                    : nothing
                }
                <sl-button
                  size="small"
                  variant="default"
                  ?loading=${this.pending === 'stop'}
                  @click=${() => this.act('stop', () => post('/api/stop'))}
                  >Stop</sl-button
                >
              </div>
            </div>`
          : this.connectForm(s)
      }
      ${
        r.state === 'connecting'
          ? html`<div class="note">
              <sl-spinner></sl-spinner> Connecting. If a sign-in page opened in your browser, finish
              it there.
              ${
                r.tunnel?.signInUrl
                  ? html`<a href=${r.tunnel.signInUrl} target="_blank" rel="noopener noreferrer"
                      >Open the sign-in page</a
                    >`
                  : nothing
              }
            </div>`
          : nothing
      }
      ${
        r.state === 'connected' && !s.session
          ? html`<div class="note">
              Connected from another browser. Connecting here ends that session.
            </div>`
          : nothing
      }
      ${r.error && r.state !== 'connected' ? html`<pre class="error">${r.error}</pre>` : nothing}
      ${
        r.tunnel
          ? html`<sl-details
              class="tunnel"
              summary=${`Tunnel started by query-gate: ${r.tunnel.running ? 'running' : 'stopped'}`}
            >
              <pre class="plan">${r.tunnel.recent.join('\n') || 'No output yet.'}</pre>
            </sl-details>`
          : nothing
      }
    </sl-card>`;
  }

  private connectForm(s: State) {
    const first = s.connections[0]?.name ?? '';
    return html`<form class="connect" @submit=${this.onSubmit}>
      <sl-select id="connection" label="Connection" value=${first} size="small">
        ${s.connections.map(
          c =>
            html`<sl-option value=${c.name}
              >${c.name} <span class="muted">${c.user}@${c.host}:${c.port}</span></sl-option
            >`,
        )}
      </sl-select>
      <sl-input
        id="password"
        type="password"
        label="Password"
        size="small"
        autocomplete="off"
        @keydown=${(e: KeyboardEvent) => e.key === 'Enter' && this.connect()}
      ></sl-input>
      <sl-button
        variant="primary"
        size="small"
        ?loading=${this.pending === 'connect'}
        @click=${this.connect}
        >Connect</sl-button
      >
    </form>`;
  }

  private credentialAlert(s: State) {
    if (!s.session || s.credential === 'valid' || s.credential === null) return nothing;
    if (s.credential === 'unavailable') {
      return html`<sl-alert variant="danger" open>
        <sl-icon slot="icon" name="exclamation-octagon"></sl-icon>
        <strong>query-gate couldn't read its key from the Keychain,</strong> so nothing can be
        approved. ${s.credentialProblem} Stop and connect again, and choose Allow (not Always Allow)
        when macOS asks.
      </sl-alert>`;
    }
    const tampered = s.credential === 'tampered';
    return html`<sl-alert variant=${tampered ? 'danger' : 'primary'} open>
      <sl-icon slot="icon" name="fingerprint"></sl-icon>
      ${
        tampered
          ? html`<strong>The stored Touch ID key doesn't match.</strong> It was changed outside
              query-gate, or the database password changed. Register again, and look into it if you
              didn't expect this.`
          : html`<strong>Register Touch ID.</strong> Approving a batch of queries needs it.`
      }
      <div class="alert-actions">
        <sl-input
          id="register-password"
          type="password"
          size="small"
          autocomplete="off"
          placeholder="Database password, again"
          @keydown=${(e: KeyboardEvent) => e.key === 'Enter' && this.register()}
        ></sl-input>
        <sl-button
          size="small"
          variant="primary"
          ?loading=${this.pending === 'register'}
          @click=${this.register}
          >Register Touch ID</sl-button
        >
      </div>
    </sl-alert>`;
  }

  private batchCard(s: State, b: Batch) {
    const open = b.status === 'open';
    const waiting = b.requests.some(r => r.status === 'pending');
    const canApprove = open && waiting && s.session && s.credential === 'valid';
    return html`<sl-card class=${`batch ${open ? 'open' : 'closed'}`}>
      <div class="card-head">
        <div>
          <strong>${b.title}</strong> <span class="muted small">batch ${b.id}</span>
          ${originText(b.origin).map(t => html`<sl-tag size="small">${t}</sl-tag>`)}
        </div>
        <div class="right">
          ${open ? nothing : html`<sl-badge variant="neutral">Done</sl-badge>`}
          ${open && b.approved && !b.needsApproval ? html`<sl-badge variant="success">Approved</sl-badge>` : nothing}
          ${
            open && b.needsApproval
              ? html`<sl-button
                  size="small"
                  variant="primary"
                  ?disabled=${!canApprove}
                  ?loading=${this.pending === `approve-${b.id}`}
                  @click=${() =>
                    this.act(`approve-${b.id}`, () =>
                      approveBatch(
                        b.id,
                        b.requests
                          .filter(r => r.status === 'pending')
                          .map(r => ({ id: r.id, hash: r.hash })),
                      ),
                    )}
                >
                  <sl-icon slot="prefix" name="fingerprint"></sl-icon>Approve batch
                </sl-button>`
              : nothing
          }
          ${
            open && waiting
              ? html`<sl-button
                  size="small"
                  variant="text"
                  @click=${() => this.act(`skip-rest-${b.id}`, () => post(`/api/batches/${b.id}/skip-rest`))}
                  >Skip the rest</sl-button
                >`
              : nothing
          }
        </div>
      </div>
      ${
        open && b.needsApproval
          ? html`<div class="note">
              Approving checks Touch ID once for the queries below as they are now. Each one still
              needs its own Confirm.
            </div>`
          : nothing
      }
      ${b.requests.map(r => this.requestBlock(s, b, r))}
    </sl-card>`;
  }

  private blocker(s: State, b: Batch, r: QueryRequest): string | null {
    const runner = s.runner;
    if (!s.session || runner.state !== 'connected' || runner.connection !== r.connection)
      return `Connect to ${r.connection} first.`;
    if (!b.approved) return 'Approve the batch first.';
    if (!r.approved) return 'Changed or added after the approval: approve the batch again.';
    if (runner.busy) return 'Another query is running.';
    if (!r.next) return 'Runs after the queries above.';
    return null;
  }

  private requestBlock(s: State, b: Batch, r: QueryRequest) {
    const open = b.status === 'open';
    const run = r.lastRun ? this.runs.get(r.lastRun.id) : undefined;
    const blocker = r.status === 'pending' ? this.blocker(s, b, r) : null;
    return html`<section class=${`req st-${r.status}`}>
      <div class="req-head">
        <span class="seq">${r.seq}</span>
        <strong>${r.title}</strong>
        <sl-tag size="small" variant=${STATUS_VARIANT[r.status]}>${r.status}</sl-tag>
        <sl-tag size="small">${r.connection}</sl-tag>
        <sl-tag size="small" variant=${r.kind === 'explain-analyze' ? 'warning' : 'neutral'}>
          ${KIND_LABEL[r.kind]}${r.kind === 'explain-analyze' ? ': runs the query' : ''}
        </sl-tag>
        ${r.source === 'draft' ? html`<sl-tag size="small" variant="warning">draft SQL</sl-tag>` : nothing}
        ${r.tags.map(t => html`<sl-tag size="small" pill>${t}</sl-tag>`)}
      </div>
      ${r.purpose ? html`<p class="purpose">${r.purpose}</p>` : nothing}
      ${r.means ? html`<p class="means"><span class="muted">What it means:</span> ${r.means}</p>` : nothing}
      <div class="sql-wrap">
        <pre class="sql">${highlightSql(formatSql(r.sql))}</pre>
        <sl-copy-button class="copy" value=${r.sql}></sl-copy-button>
      </div>
      ${r.lint.map(w => html`<p class="lint"><sl-icon name="exclamation-triangle"></sl-icon> ${w}</p>`)}
      ${open ? this.actions(r, blocker) : nothing}
      ${r.lastRun ? this.resultBlock(r.lastRun, r.title, run ? this.noteEditor(run) : nothing) : nothing}
      ${this.outcomeLine(r)} ${open ? this.commentEditor(r) : this.commentLine(r)}
    </section>`;
  }

  private actions(r: QueryRequest, blocker: string | null) {
    if (r.status === 'running') {
      return html`<div class="actions">
        <sl-spinner></sl-spinner> Running…
        <sl-button
          size="small"
          variant="danger"
          outline
          ?loading=${this.pending === `cancel-${r.id}`}
          @click=${() => this.act(`cancel-${r.id}`, () => post(`/api/requests/${r.id}/cancel`))}
          >Cancel</sl-button
        >
      </div>`;
    }
    if (r.status !== 'pending') return nothing;
    return html`<div class="actions">
      ${
        r.next
          ? html`<sl-button
              size="small"
              variant="primary"
              ?disabled=${blocker !== null}
              ?loading=${this.pending === `run-${r.id}`}
              @click=${() => this.act(`run-${r.id}`, () => post(`/api/requests/${r.id}/run`, { hash: r.hash }))}
              >Confirm and run</sl-button
            >`
          : nothing
      }
      <sl-button
        size="small"
        variant="default"
        @click=${() => this.act(`skip-${r.id}`, () => post(`/api/requests/${r.id}/skip`))}
        >Skip</sl-button
      >
      ${r.means ? this.answers(r) : nothing}
      ${blocker ? html`<span class="muted small">${blocker}</span>` : nothing}
    </div>`;
  }

  /** A data question can be answered without running it: assumed either way, or left for later. */
  private answers(r: QueryRequest) {
    const answer = (outcome: string, label: string) =>
      html`<sl-button
        size="small"
        variant="text"
        ?loading=${this.pending === `outcome-${r.id}`}
        @click=${() => this.act(`outcome-${r.id}`, () => post(`/api/requests/${r.id}/skip`, { outcome }))}
        >${label}</sl-button
      >`;
    return html`<span class="muted small">Or answer without running:</span>
      ${answer('assume-real', "Assume it's real")} ${answer('assume-not', "Assume it isn't")}
      ${answer('later', 'Later')}`;
  }

  private outcomeLine(r: QueryRequest) {
    if (!r.outcome) return nothing;
    const text = {
      'assume-real': "assumed it's real",
      'assume-not': "assumed it isn't",
      later: 'left for later',
    }[r.outcome];
    return html`<p class="comment">
      <span class="muted">Answered without running:</span> ${text}
    </p>`;
  }

  private commentLine(r: QueryRequest) {
    if (!r.comment) return nothing;
    return html`<p class="comment"><span class="muted">Comment:</span> ${r.comment}</p>`;
  }

  private commentEditor(r: QueryRequest) {
    return html`<sl-details
      class="comment-box"
      summary=${r.comment ? `Comment: ${r.comment}` : 'Comment for the agent'}
    >
      <sl-textarea
        id=${`comment-${r.id}`}
        rows="2"
        resize="auto"
        value=${r.comment ?? ''}
      ></sl-textarea>
      <sl-button
        size="small"
        @click=${() => {
          const el = this.querySelector<HTMLElement & { value: string }>(`#comment-${r.id}`);
          void this.act(`comment-${r.id}`, () =>
            post(`/api/requests/${r.id}/comment`, { comment: el?.value ?? '' }),
          );
        }}
        >Save comment</sl-button
      >
    </sl-details>`;
  }

  private noteEditor(run: Run) {
    return html`<div class="note-box">
      <sl-textarea
        id=${`note-${run.id}`}
        rows="1"
        resize="auto"
        placeholder="Note on this result"
        value=${run.note ?? ''}
      ></sl-textarea>
      <sl-button
        size="small"
        @click=${() => {
          const el = this.querySelector<HTMLElement & { value: string }>(`#note-${run.id}`);
          void this.act(`note-${run.id}`, async () => {
            await post(`/api/runs/${run.id}/note`, { note: el?.value ?? '' });
            const next = new Map(this.runs);
            next.delete(run.id);
            this.runs = next;
          });
        }}
        >Save note</sl-button
      >
    </div>`;
  }
}

customElements.define('qg-app', QgApp);
