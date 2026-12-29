/**
 * REST client for the Hermes Gateway phone bridge. Pure (fetch is injectable) — unit-tested in Node.
 */
import type {
  ApprovalRequest,
  Attachment,
  CronAction,
  CronActionResponse,
  CronJobsPage,
  KanbanActionResponse,
  KanbanAssigneesResponse,
  KanbanCreateRequest,
  KanbanLog,
  KanbanStatusRequest,
  KanbanPage,
  KanbanTaskDetail,
  Health,
  GitDiff,
  GitStatus,
  LocalModelsResponse,
  MemoryGraphResponse,
  MemoryNote,
  MemoryResponse,
  MemoryUserResponse,
  ModelCatalog,
  Project,
  ProjectRef,
  PairRequestResponse,
  SearchResponse,
  PairRequestStatus,
  MessagesPage,
  PairCompleteRequest,
  PairCompleteResponse,
  SendResponse,
  Session,
  SessionsPage,
  SetModelResponse,
  SetThemeResponse,
  SlashCommand,
} from './types';

export class BridgeError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'BridgeError';
    this.status = status;
    this.code = code;
    Object.setPrototypeOf(this, BridgeError.prototype);
  }

  /** Network-level failure: PC off, Tailscale down, wrong address. */
  get unreachable(): boolean {
    return this.status === 0;
  }

  /** The device token is no longer accepted — re-pair. */
  get unauthorized(): boolean {
    return this.status === 401;
  }
}

export function isBridgeError(err: unknown): err is BridgeError {
  return err instanceof BridgeError;
}

/** Git answers only after the PC has run a few commands (10 s each) — its own budget is larger. */
const GIT_TIMEOUT_MS = 30_000;
/** The graph is built off a whole vault on the PC and is megabytes of JSON — more patience than a list. */
const MEMORY_GRAPH_TIMEOUT_MS = 60_000;
/** A kanban write waits for the PC's `hermes kanban` (30 s cap each; a requeue note runs two). */
const KANBAN_WRITE_TIMEOUT_MS = 70_000;

export interface BridgeClientOptions {
  baseUrl: string;
  token?: string | null;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export function normalizeBaseUrl(url: string): string {
  const t = url.trim().replace(/\/+$/, '');
  if (!t) return '';
  // T16+: the bridge is TLS-only — bare hosts and stale http:// entries default to https.
  return /^https?:\/\//i.test(t) ? t.replace(/^http:\/\//i, 'https://') : `https://${t}`;
}

export class BridgeClient {
  readonly baseUrl: string;
  private readonly token: string | null;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  /** Uploads go through XMLHttpRequest in the app (see post()); tests keep using the injected fetch. */
  private readonly useXhr: boolean;

  constructor(opts: BridgeClientOptions) {
    this.baseUrl = normalizeBaseUrl(opts.baseUrl);
    this.token = opts.token ?? null;
    this.fetchImpl = opts.fetchImpl ?? ((...a) => fetch(...a));
    this.timeoutMs = opts.timeoutMs ?? 12_000;
    this.useXhr = !opts.fetchImpl && typeof XMLHttpRequest !== 'undefined';
  }

  /**
   * One fetch, one deadline. `signal` is the caller's own cancel owner (a screen unmounting, a
   * request superseded by a newer board): aborting it aborts this fetch and rejects with code
   * `ABORTED`, which is distinct from the client's own `TIMEOUT` so callers can stay silent.
   */
  private async request<T>(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    auth = true,
    timeoutMs = this.timeoutMs,
    signal?: AbortSignal,
  ): Promise<T> {
    if (!this.baseUrl) throw new BridgeError(0, 'NO_ADDRESS', 'PC address is not set');
    if (signal?.aborted) throw new BridgeError(0, 'ABORTED', 'Request cancelled');
    const headers: Record<string, string> = { Accept: 'application/json' };
    const isForm = typeof FormData !== 'undefined' && body instanceof FormData;
    // multipart: fetch sets the boundary itself
    if (body !== undefined && !isForm) headers['Content-Type'] = 'application/json';
    if (auth) {
      if (!this.token) throw new BridgeError(401, 'NOT_PAIRED', 'This phone is not paired');
      headers.Authorization = `Bearer ${this.token}`;
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    const cancel = () => ctrl.abort();
    signal?.addEventListener('abort', cancel);
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : isForm ? (body as FormData) : JSON.stringify(body),
        signal: ctrl.signal,
      });
    } catch (err) {
      const aborted = (err as { name?: string } | null)?.name === 'AbortError';
      const cancelled = aborted && Boolean(signal?.aborted);
      throw new BridgeError(
        0,
        cancelled ? 'ABORTED' : aborted ? 'TIMEOUT' : 'UNREACHABLE',
        cancelled
          ? 'Request cancelled'
          : aborted
            ? `No answer from the PC in ${Math.round(timeoutMs / 1000)}s`
            : String(err),
      );
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
    }
    const text = await res.text();
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    if (!res.ok) {
      const e = (json as { error?: { code?: string; message?: string } } | null)?.error;
      throw new BridgeError(
        res.status,
        e?.code ?? (res.status === 404 ? 'NOT_FOUND' : `HTTP_${res.status}`),
        e?.message ?? (text.slice(0, 200) || res.statusText),
      );
    }
    if (json === null) throw new BridgeError(res.status, 'BAD_RESPONSE', 'PC answered with non-JSON');
    return json as T;
  }

  /** Unauthenticated; also proves the address really is a Hermes phone bridge. */
  async health(): Promise<Health> {
    const h = await this.request<Health>('GET', '/v1/health', undefined, false);
    if (!h || typeof h.apiVersion !== 'number' || !h.hub?.hubId) {
      throw new BridgeError(200, 'NOT_A_BRIDGE', 'That address answered, but it is not a Hermes phone bridge');
    }
    return h;
  }

  pairComplete(req: PairCompleteRequest): Promise<PairCompleteResponse> {
    return this.request('POST', '/v1/pair/complete', req, false);
  }

  pairRequest(req: { deviceName: string; platform: string; appVersion: string }): Promise<PairRequestResponse> {
    return this.request('POST', '/v1/pair/request', req, false);
  }

  pairRequestStatus(requestId: string): Promise<PairRequestStatus> {
    return this.request('GET', `/v1/pair/request/${encodeURIComponent(requestId)}`, undefined, false);
  }

  projects(): Promise<{ items: Project[] }> {
    return this.request('GET', '/v1/projects');
  }

  sessions(
    q: { limit?: number; before?: number | null; source?: string; all?: boolean; project?: string } = {},
  ): Promise<SessionsPage> {
    const qs = new URLSearchParams();
    if (q.project) qs.set('project', q.project);
    if (q.limit) qs.set('limit', String(q.limit));
    if (q.before != null) qs.set('before', String(q.before));
    if (q.source) qs.set('source', q.source);
    if (q.all) qs.set('all', '1');
    const s = qs.toString();
    return this.request('GET', `/v1/sessions${s ? `?${s}` : ''}`);
  }

  session(id: string): Promise<Session> {
    return this.request('GET', `/v1/sessions/${encodeURIComponent(id)}`);
  }

  /** Without `after`: the latest `limit` messages. With `after`: everything newer than that id. */
  messages(sessionId: string, q: { after?: number; limit?: number } = {}): Promise<MessagesPage> {
    const qs = new URLSearchParams();
    if (q.limit) qs.set('limit', String(q.limit));
    if (q.after) qs.set('after', String(q.after));
    const s = qs.toString();
    return this.request('GET', `/v1/sessions/${encodeURIComponent(sessionId)}/messages${s ? `?${s}` : ''}`);
  }

  /**
   * Search every session on the PC (`GET /v1/search`). The PC queries its word FTS index first and
   * then trigram substrings, so stems in any script (Cyrillic included) match; each hit carries
   * `<mark>`-wrapped context. Filters: one session, one project.
   */
  search(
    q: string,
    opts: { limit?: number; session?: string; project?: string } = {},
  ): Promise<SearchResponse> {
    const qs = new URLSearchParams();
    qs.set('q', q);
    if (opts.limit) qs.set('limit', String(opts.limit));
    if (opts.session) qs.set('session', opts.session);
    if (opts.project) qs.set('project', opts.project);
    return this.request('GET', `/v1/search?${qs.toString()}`);
  }

  /**
   * What Hermes knows about X (`GET /v1/memory/search`): a read-only keyword search over the notes
   * of the PC's own brain vault — the same store the agent recalls from. Notes come back as cards
   * with their date and project, each carrying a `<mark>`-wrapped snippet. `available: false` means
   * this PC has no memory set up at all.
   */
  memory(q: string, opts: { limit?: number; project?: string } = {}): Promise<MemoryResponse> {
    const qs = new URLSearchParams();
    qs.set('q', q);
    if (opts.limit) qs.set('limit', String(opts.limit));
    if (opts.project) qs.set('project', opts.project);
    return this.request('GET', `/v1/memory/search?${qs.toString()}`);
  }

  /**
   * The owner's `user/*.md` facts, trimmed (`GET /v1/memory/user`): what the phone's own Mate keeps as its
   * cache of "who I talk to". Same read-only vault as `memory()`; `rev` says whether the cache is current.
   */
  memoryUser(limit?: number): Promise<MemoryUserResponse> {
    return this.request('GET', `/v1/memory/user${limit ? `?limit=${limit}` : ''}`);
  }

  /** GGUF files the PC keeps for the phone's own LLM (`GET /v1/models/local`). */
  localModels(): Promise<LocalModelsResponse> {
    return this.request('GET', '/v1/models/local');
  }

  /**
   * Where to download one model file (`GET /v1/models/local/<name>`, answers `Range`). The PC checks the name
   * against its own folder, so the phone never composes a path.
   */
  localModelSource(name: string): { uri: string; headers: Record<string, string> } {
    return {
      uri: `${this.baseUrl}/v1/models/local/${encodeURIComponent(name)}`,
      headers: this.token ? { Authorization: `Bearer ${this.token}` } : {},
    };
  }

  /**
   * The whole memory vault as one graph (`GET /v1/memory/graph`). Big on purpose (a live vault is ~7 MB
   * with the archive left out), so the deadline is generous and the caller can cancel it. `archived: 0`
   * leaves the forgotten notes out — the app's default; `1` brings them back and may come back `truncated`.
   */
  memoryGraph(
    opts: { archived?: 0 | 1; project?: string; minShared?: number; limitDocs?: number } = {},
    signal?: AbortSignal,
  ): Promise<MemoryGraphResponse> {
    const qs = new URLSearchParams();
    if (opts.archived !== undefined) qs.set('archived', String(opts.archived));
    if (opts.project) qs.set('project', opts.project);
    if (opts.minShared) qs.set('minShared', String(opts.minShared));
    if (opts.limitDocs) qs.set('limitDocs', String(opts.limitDocs));
    const q = qs.toString();
    return this.request(
      'GET',
      `/v1/memory/graph${q ? `?${q}` : ''}`,
      undefined,
      true,
      Math.max(this.timeoutMs, MEMORY_GRAPH_TIMEOUT_MS),
      signal,
    );
  }

  /** One vault note for the sheet a graph tap opens (`GET /v1/memory/note`); 404 `MEMORY_NOTE_NOT_FOUND` for an unknown id. */
  memoryNote(id: string, signal?: AbortSignal): Promise<MemoryNote> {
    return this.request('GET', `/v1/memory/note?id=${encodeURIComponent(id)}`, undefined, true, this.timeoutMs, signal);
  }

  /** Disconnect this phone on the PC side too (token stops working). */
  revokeSelf(): Promise<{ ok: boolean }> {
    return this.request('POST', '/v1/device/revoke', {});
  }

  /**
   * What is uncommitted in a project folder (`GET /v1/git/status`) — read-only on the PC: it runs
   * `git status`/`rev-parse`/`rev-list` inside that folder and never writes to it. `repo: false`
   * means the folder is not a git work tree at all.
   */
  gitStatus(project: string): Promise<GitStatus> {
    const qs = new URLSearchParams({ project });
    return this.request('GET', `/v1/git/status?${qs.toString()}`, undefined, true, GIT_TIMEOUT_MS);
  }

  /**
   * The unified diff (`git diff -U3`) of everything uncommitted, or of one `path` inside the
   * folder. The PC caps it at 200 KB and refuses a path outside the project folder.
   */
  gitDiff(project: string, path?: string): Promise<GitDiff> {
    const qs = new URLSearchParams({ project });
    if (path) qs.set('path', path);
    return this.request('GET', `/v1/git/diff?${qs.toString()}`, undefined, true, GIT_TIMEOUT_MS);
  }

  /** A phone chat; with `project` the agent is told to work in that project's folder. */
  newChat(project?: string): Promise<{ chatId: string; project: ProjectRef | null }> {
    return this.request('POST', '/v1/chats', project ? { project } : {});
  }

  /** `clientMessageId` makes retries idempotent (the Gateway drops duplicates for 10 min).
   *  `voice` carries the chat's "answer with voice" switch so the PC synthesizes TTS for this turn
   *  (undefined = client has no opinion, older app). */
  send(
    chatId: string,
    text: string,
    clientMessageId: string,
    files: Attachment[] = [],
    voice?: boolean,
  ): Promise<SendResponse> {
    return this.post(`/v1/chats/${encodeURIComponent(chatId)}/messages`, text, clientMessageId, files, voice);
  }

  /**
   * Continue ANY session (PC terminal, desktop app, Telegram, …). The Gateway attaches a phone route
   * to it like `/resume` and runs the turn there; 409 SESSION_BUSY while another client is mid-turn.
   */
  sendToSession(
    sessionId: string,
    text: string,
    clientMessageId: string,
    files: Attachment[] = [],
    voice?: boolean,
  ): Promise<SendResponse> {
    return this.post(`/v1/sessions/${encodeURIComponent(sessionId)}/messages`, text, clientMessageId, files, voice);
  }

  /** JSON for text, multipart when files are attached (`{uri,name,type}` parts streamed from disk). */
  private post(
    path: string,
    text: string,
    clientMessageId: string,
    files: Attachment[],
    voice?: boolean,
  ): Promise<SendResponse> {
    if (!files.length) {
      return this.request('POST', path, voice === undefined ? { text, clientMessageId } : { text, clientMessageId, voice });
    }
    const form = new FormData();
    form.append('text', text);
    form.append('clientMessageId', clientMessageId);
    if (voice !== undefined) form.append('voice', voice ? '1' : '0');
    for (const f of files) form.append('file', { uri: f.uri, name: f.name, type: f.mime } as unknown as Blob);
    const timeout = Math.max(this.timeoutMs, 120_000);
    // Expo replaces global fetch with expo/fetch, which rejects `uri` FormData parts ("Unsupported
    // FormDataPart implementation") before any network I/O. React Native's XMLHttpRequest still goes
    // through RN networking, which reads file:// / content:// parts itself. Tests inject fetchImpl.
    if (this.useXhr) return this.xhrForm<SendResponse>(path, form, timeout);
    return this.request('POST', path, form, true, timeout);
  }

  private xhrForm<T>(path: string, form: FormData, timeoutMs: number): Promise<T> {
    if (!this.baseUrl) return Promise.reject(new BridgeError(0, 'NO_ADDRESS', 'PC address is not set'));
    if (!this.token) return Promise.reject(new BridgeError(401, 'NOT_PAIRED', 'This phone is not paired'));
    return new Promise<T>((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', `${this.baseUrl}${path}`);
      xhr.setRequestHeader('Accept', 'application/json');
      xhr.setRequestHeader('Authorization', `Bearer ${this.token}`);
      xhr.timeout = timeoutMs;
      xhr.onload = () => {
        let json: unknown = null;
        try {
          json = xhr.responseText ? JSON.parse(xhr.responseText) : null;
        } catch {
          json = null;
        }
        if (xhr.status >= 200 && xhr.status < 300) return resolve(json as T);
        const e = (json as { error?: { code?: string; message?: string } } | null)?.error;
        reject(new BridgeError(xhr.status, e?.code ?? `HTTP_${xhr.status}`, e?.message ?? xhr.responseText.slice(0, 200)));
      };
      xhr.onerror = () => reject(new BridgeError(0, 'UNREACHABLE', 'Upload failed: network error'));
      xhr.ontimeout = () =>
        reject(new BridgeError(0, 'TIMEOUT', `No answer from the PC in ${Math.round(timeoutMs / 1000)}s`));
      xhr.send(form);
    });
  }

  /** Which Hermes session a phone chat turned into (null until the agent picked it up). */
  chatSession(chatId: string): Promise<{ chatId: string; sessionId: string | null }> {
    return this.request('GET', `/v1/chats/${encodeURIComponent(chatId)}/session`);
  }

  /**
   * Scheduled jobs on the PC (`GET /v1/cron`) — read straight from the gateway's own job store.
   * Read-only: pausing/resuming goes through `cronAction`, never through this view. `signal` lets a
   * screen drop a read it no longer wants (Home refreshed away, screen unmounted).
   */
  cron(signal?: AbortSignal): Promise<CronJobsPage> {
    return this.request('GET', '/v1/cron', undefined, true, undefined, signal);
  }

  /**
   * Pause / resume / run one job: the PC executes its own `hermes cron <action> <id>`, so the
   * running scheduler (not the phone, not the bridge) owns the change. `ok` is the CLI's exit code;
   * `stdout_tail` carries its sentence, which is worth showing when the tap was refused.
   */
  cronAction(id: string, action: CronAction): Promise<CronActionResponse> {
    return this.request('POST', `/v1/cron/${encodeURIComponent(id)}/${action}`);
  }

  /**
   * Task boards on the PC (`GET /v1/kanban`) — a read-only projection of the dispatcher's own
   * `~/.hermes/kanban/boards/<slug>/kanban.db`. `board` defaults to the PC's active board; `status`
   * narrows the card list while `counts` always describe the whole board. `signal` lets the screen
   * drop a request it no longer wants (board switched away, screen unmounted).
   */
  kanban(q: { board?: string; status?: string; signal?: AbortSignal } = {}): Promise<KanbanPage> {
    const qs = new URLSearchParams();
    if (q.board) qs.set('board', q.board);
    if (q.status) qs.set('status', q.status);
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return this.request('GET', `/v1/kanban${suffix}`, undefined, true, undefined, q.signal);
  }

  /** One card: header, description, the last run's summary and the comment timeline. */
  kanbanTask(board: string, taskId: string): Promise<KanbanTaskDetail> {
    return this.request('GET', `/v1/kanban/${encodeURIComponent(board)}/${encodeURIComponent(taskId)}`);
  }

  /** Tail of a card's worker log (`tail` in bytes, the PC caps it at 64 KB; default 16 KB). */
  kanbanLog(board: string, taskId: string, tail?: number): Promise<KanbanLog> {
    const suffix = tail ? `?tail=${Math.floor(tail)}` : '';
    return this.request(
      'GET',
      `/v1/kanban/${encodeURIComponent(board)}/${encodeURIComponent(taskId)}/log${suffix}`,
    );
  }

  /**
   * Leave a note on a card (`hermes kanban comment`, author «phone»). A running worker reads it
   * within seconds; `requeue` (running cards only, else 409) also releases the claim so the card
   * restarts with the note in context. `ok` is the CLI's exit status — a refusal comes back as
   * `ok:false` with its sentence in `stdout_tail`, not as an HTTP error.
   */
  kanbanComment(board: string, taskId: string, body: string, requeue = false): Promise<KanbanActionResponse> {
    return this.request(
      'POST',
      `/v1/kanban/${encodeURIComponent(board)}/${encodeURIComponent(taskId)}/comment`,
      requeue ? { body, requeue: true } : { body },
      true,
      KANBAN_WRITE_TIMEOUT_MS,
    );
  }

  /**
   * Move a card (the PC picks `unblock|reopen-review|promote|block|complete|archive` from the card's
   * current status). Targets a worker owns (`review|running|scheduled`) and moves the CLI has no verb
   * for are 409s (`KANBAN_STATUS_LOCKED|UNSUPPORTED|NO_CHANGE`).
   */
  kanbanStatus(board: string, taskId: string, req: KanbanStatusRequest): Promise<KanbanActionResponse> {
    return this.request(
      'POST',
      `/v1/kanban/${encodeURIComponent(board)}/${encodeURIComponent(taskId)}/status`,
      req,
      true,
      KANBAN_WRITE_TIMEOUT_MS,
    );
  }

  /** Create a card (`hermes kanban create`); the new id comes back as `taskId`. */
  kanbanCreate(board: string, req: KanbanCreateRequest): Promise<KanbanActionResponse> {
    return this.request('POST', `/v1/kanban/${encodeURIComponent(board)}/tasks`, req, true, KANBAN_WRITE_TIMEOUT_MS);
  }

  /** Profiles a card can be given to (`hermes kanban assignees`). */
  kanbanAssignees(board?: string): Promise<KanbanAssigneesResponse> {
    const suffix = board ? `?board=${encodeURIComponent(board)}` : '';
    return this.request('GET', `/v1/kanban/assignees${suffix}`);
  }

  /** Slash-command catalog from the gateway's own registry (desktop composer parity). */
  commands(refresh = false): Promise<{ items: SlashCommand[] }> {
    return this.request('GET', `/v1/commands${refresh ? '?refresh=1' : ''}`);
  }

  /** Provider/model catalog (same inventory as the desktop picker) + the chat's current model. */
  models(sessionId?: string, refresh = false): Promise<ModelCatalog> {
    const qs = new URLSearchParams();
    if (sessionId) qs.set('session', sessionId);
    if (refresh) qs.set('refresh', '1');
    const s = qs.toString();
    return this.request('GET', `/v1/models${s ? `?${s}` : ''}`);
  }

  /**
   * Switch THIS chat's model — the gateway runs its own `/model … --session` (guards, override, DB).
   * `reasoning` rides along as `--reasoning <level>` on the same command; the gateway clamps it.
   */
  setModel(body: {
    sessionId?: string;
    chatId?: string;
    model: string;
    provider?: string;
    reasoning?: string;
  }): Promise<SetModelResponse> {
    return this.request('POST', '/v1/model', body);
  }

  /**
   * Remember this phone's theme pick on the PC (`POST /v1/theme`).
   *
   * The PC stores the id in its own `settings.json` — one key, every other preference preserved,
   * atomic 0600 write — and leaves `config.yaml dashboard.theme` (the desktop's live look) alone on
   * purpose. A PC that ships a fixed catalog answers 404 `THEME_NOT_FOUND` for an id it does not
   * offer, and an unwritable settings file is 503 `SETTINGS_WRITE_FAILED`; both arrive as a
   * `BridgeError` carrying the PC's own text, which the settings screen shows verbatim.
   */
  setTheme(themeId: string): Promise<SetThemeResponse> {
    return this.request('POST', '/v1/theme', { themeId });
  }

  /** Cards still waiting for a tap (reconnect-safe: re-read after every hello). */
  pendingApprovals(): Promise<{ items: ApprovalRequest[] }> {
    return this.request('GET', '/v1/pending');
  }

  /**
   * Answer one card: `choice` comes from its `actions` (exec: once/session/always/deny,
   * slash: once/always/cancel, clarify: the option text or `__other__` + `text`).
   */
  resolveApproval(id: string, choice: string, text?: string): Promise<{ ok: boolean; id: string; choice: string }> {
    return this.request('POST', `/v1/approvals/${encodeURIComponent(id)}`, text ? { choice, text } : { choice });
  }

  /**
   * Image/raw source for the file a tool call pointed at. `source=tool` is what lets the PC serve
   * its own cache (paths that came out of stored tool arguments), never an arbitrary file.
   */
  artifactSource(path: string): { uri: string; headers: Record<string, string> } {
    const qs = new URLSearchParams({ path, mode: 'raw', source: 'tool' });
    return {
      uri: `${this.baseUrl}/v1/artifact?${qs.toString()}`,
      headers: this.token ? { Authorization: `Bearer ${this.token}` } : {},
    };
  }

  /** Text preview of an artifact (the PC caps it at 200 KB and answers 413 above that). */
  async artifactText(path: string): Promise<string> {
    if (!this.baseUrl) throw new BridgeError(0, 'NO_ADDRESS', 'PC address is not set');
    if (!this.token) throw new BridgeError(401, 'NOT_PAIRED', 'This phone is not paired');
    const qs = new URLSearchParams({ path, mode: 'text', source: 'tool' });
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}/v1/artifact?${qs.toString()}`, {
        method: 'GET',
        headers: { Accept: 'text/plain', Authorization: `Bearer ${this.token}` },
        signal: ctrl.signal,
      });
    } catch (err) {
      const aborted = (err as { name?: string } | null)?.name === 'AbortError';
      throw new BridgeError(
        0,
        aborted ? 'TIMEOUT' : 'UNREACHABLE',
        aborted ? `No answer from the PC in ${Math.round(this.timeoutMs / 1000)}s` : String(err),
      );
    } finally {
      clearTimeout(timer);
    }
    const body = await res.text();
    if (!res.ok) {
      let json: { error?: { code?: string; message?: string } } | null = null;
      try {
        json = JSON.parse(body);
      } catch {
        json = null;
      }
      const e = json?.error;
      throw new BridgeError(res.status, e?.code ?? `HTTP_${res.status}`, e?.message ?? (body.slice(0, 200) || res.statusText));
    }
    return body;
  }

  /**
   * Image/audio source for a transcript attachment or a voice reply: the bridge serves Hermes
   * cache files, auth via header. An arrow property because screens pass it down as a plain
   * callback (`mediaSource={client.mediaSource}`), where `this` would otherwise be gone.
   */
  readonly mediaSource = (path: string): { uri: string; headers: Record<string, string> } => ({
    uri: `${this.baseUrl}/v1/media?path=${encodeURIComponent(path)}`,
    headers: this.token ? { Authorization: `Bearer ${this.token}` } : {},
  });
}

export function wsUrl(baseUrl: string, token?: string): string {
  const b = normalizeBaseUrl(baseUrl).replace(/^http/i, 'ws');
  // T16: token in client.hello frame, not URL
  if (token) {
    return `${b}/v1/ws?access_token=${encodeURIComponent(token)}`;
  }
  return `${b}/v1/ws`;
}

export function newClientMessageId(): string {
  const rnd = Math.random().toString(36).slice(2, 10);
  return `m_${Date.now().toString(36)}_${rnd}`;
}
