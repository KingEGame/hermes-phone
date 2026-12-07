/**
 * Wire types of the Hermes Gateway `phone` platform (plugin ~/.hermes/plugins/phone_bridge).
 * The PC's ~/.hermes/state.db is the single source of truth: the phone only mirrors it.
 */

export const BRIDGE_API_VERSION = 1;
export const DEFAULT_BRIDGE_PORT = 8097;

export type SessionStatus = 'working' | 'idle' | 'ended';
export type Role = 'user' | 'assistant' | 'system' | 'tool';

export interface Health {
  ok: boolean;
  apiVersion: number;
  time: string;
  hub: {
    status: 'up';
    uptimeSec: number;
    displayName: string;
    hubId: string;
    /** Every address a phone may use (Tailscale IP, MagicDNS, LAN). */
    addresses?: string[];
  };
  pairing: { required: boolean; devicesPaired: number; oneTap?: boolean };
  /** Highest message id the Gateway has seen. */
  cursor: number;
  /** Connected WebSocket clients. */
  clients: number;
}

export interface Session {
  id: string;
  /** Where the session was started: cli, desktop, telegram, discord, phone, … */
  source: string;
  title: string;
  chatId: string | null;
  model: string | null;
  messageCount: number;
  startedAt: string | null;
  updatedAt: string | null;
  endedAt: string | null;
  endReason: string | null;
  status: SessionStatus;
  lastRole: string | null;
  preview: string | null;
  /** Phone may only write into sessions it started itself. */
  canSend: boolean;
  /** Hermes project (desktop sidebar / `hermes project`) the session belongs to. */
  project?: ProjectRef | null;
}

/** A local file picked on the phone (content:// or file:// uri), uploaded with the message. */
export interface Attachment {
  uri: string;
  name: string;
  mime: string;
  size?: number | null;
}

export interface ProjectRef {
  slug: string;
  name: string;
}

export interface Project extends ProjectRef {
  icon: string | null;
  color: string | null;
  description: string | null;
  /** Primary folder on the PC. */
  path: string | null;
  sessionCount: number;
  workingCount: number;
  updatedAt: string | null;
}

export interface SessionsPage {
  items: Session[];
  /** Pass as `before` for the next (older) page; null when exhausted. */
  nextBefore: number | null;
  cursor: number;
}

export interface Message {
  /** state.db messages.id — INTEGER, monotonically increasing across all sessions. */
  id: number;
  sessionId: string;
  role: Role;
  content: string;
  toolName: string | null;
  /** Tool names only (kept for older clients); `toolDetails` carries the arguments. */
  toolCalls: string[] | null;
  createdAt: string | null;
  finishReason: string | null;
  /** Machine-authored user row (e.g. a model switch) — render as a system line, not a bubble. */
  notice?: boolean;
  displayKind?: string | null;
  /** Attachments the user sent with this message (served from the PC's Hermes cache). */
  media?: MediaRef[];
  /** The assistant's thinking, when the PC stored it. */
  reasoning?: string | null;
  /** Tool calls of this assistant turn with their JSON arguments. */
  toolDetails?: ToolCall[];
  toolCallId?: string | null;
}

export interface MediaRef {
  kind: string;
  name: string;
  path: string;
}

export interface ToolCall {
  name: string;
  args: string;
}

/** A gateway slash command (the same registry the desktop composer's `/` popover uses). */
export interface SlashCommand {
  name: string;
  description: string;
  argsHint: string;
  category: string;
  subcommands: string[];
  argumentMode: string | null;
  aliases: string[];
  /** Asks for a confirm tap on the phone (new/reset/undo/compress). */
  destructive: boolean;
}

export interface ModelOption {
  id: string;
  vision?: boolean;
  tools?: boolean;
  reasoning?: boolean;
}

export interface ModelProvider {
  slug: string;
  name: string;
  models: ModelOption[];
}

export interface ModelCatalog {
  /** `reasoning` is the level the chat runs at (gateway's own record), null/absent when unknown. */
  current: { model: string; provider: string; reasoning?: string | null };
  providers: ModelProvider[];
}

/** One button on an approval card (labels come from the gateway's own prompt). */
export interface ApprovalAction {
  label: string;
  choice: string;
  /** primary | danger | "" */
  style: string;
}

/**
 * A decision the PC is waiting for: dangerous command, destructive slash command, or a `clarify`
 * question. Answer with `client.resolveApproval`.
 */
export interface ApprovalRequest {
  id: string;
  kind: 'exec' | 'slash' | 'clarify';
  sessionKey: string;
  /** Phone chat (`p_…`) or a route for a foreign session (`r_<sessionId>`). */
  chatId: string;
  title: string;
  text: string;
  command: string | null;
  actions: ApprovalAction[];
  createdAt: number;
  expiresAt: number | null;
}

export interface SetModelResponse {
  accepted: boolean;
  model: string;
  provider: string;
  /** The reasoning level that rode along with the pick (null when none was sent). */
  reasoning?: string | null;
  scope: string;
  chatId: string;
}

/** `POST /v1/theme` — the PC remembered this phone's pick in its own `settings.json`. */
export interface SetThemeResponse {
  ok: boolean;
  /** The id the PC now reports as selected (the one that was sent). */
  current: string;
  themeId: string;
  /** ISO-8601 UTC stamp of the write, so a watcher can tell a fresh pick from an old file. */
  updatedAt: string;
}

export interface MessagesPage {
  sessionId: string;
  status: 'working' | 'idle';
  messages: Message[];
  cursor: number;
}

/**
 * One message matched by `GET /v1/search`. `snippet` is the surrounding text with the query wrapped
 * in `<mark>…</mark>` — render it through the search screen's span helper, never as HTML.
 */
export interface SearchHit {
  sessionId: string;
  /** state.db messages.id — unique per row, so two indexes matching one message yield one hit. */
  messageId: number;
  role: Role;
  snippet: string;
  title: string;
  source: string;
  createdAt: string | null;
  project?: ProjectRef | null;
}

export interface SearchResponse {
  items: SearchHit[];
  /** The query the PC actually ran (trimmed, whitespace-collapsed, capped at 200 chars). */
  q: string;
}

/**
 * One note the PC's long-term memory (the brain vault) holds about the query. `snippet` is the
 * matching line with every occurrence wrapped in `<mark>…</mark>` — render it through the span
 * helper, never as HTML. `date` is the note's own day (`YYYY-MM-DD`), not a timestamp.
 */
export interface MemoryHit {
  /** Vault note id (`user-…`, `hermes-<session>`) — shown as the citation. */
  id: string;
  /** `user` for facts about the owner, `project` for a project's session note. */
  scope: string;
  project?: ProjectRef | null;
  date: string | null;
  title: string;
  snippet: string;
  pinned: boolean;
}

export interface MemoryResponse {
  items: MemoryHit[];
  /** The query the PC actually ran (trimmed, whitespace-collapsed, capped at 200 chars). */
  q: string;
  /** False when this PC has no memory vault at all — no notes yet, not "nothing matches". */
  available: boolean;
}

/** One `user/*.md` fact of the brain vault, trimmed for the phone's own Mate (`GET /v1/memory/user`). */
export interface MemoryUserNote {
  id: string;
  title: string;
  date: string | null;
  pinned: boolean;
  /** The note body, cut to a few hundred words by the PC. */
  text: string;
}

export interface MemoryUserResponse {
  items: MemoryUserNote[];
  /** Changes only when the list does (same rev = same cache, nothing to rewrite). */
  rev: string;
  available: boolean;
}

/** One GGUF the PC offers to the phone's own LLM (`GET /v1/models/local`). */
export interface LocalModelFile {
  name: string;
  size: number;
  sha256: string;
  /** What `expo-file-system` can hash natively: the check of a finished download. */
  md5: string;
  modified: number;
  /** The model the on-device spike measured; the app preselects it. */
  recommended: boolean;
}

export interface LocalModelsResponse {
  items: LocalModelFile[];
  /** False when the PC has no model folder at all (nothing was ever put there). */
  available: boolean;
}

/**
 * One memory (an entity a note names) inside a graph document. The PC sends the shape
 * `@supermemory/memory-graph` consumes; the app only reads what it needs and passes the rest through.
 */
export interface MemoryGraphMemory {
  id: string;
  memory: string;
  memoryRelations?: Record<string, 'updates' | 'extends' | 'derives'> | null;
  isLatest?: boolean;
  isForgotten?: boolean;
  [key: string]: unknown;
}

/** One vault note as a graph document (`id` is `note:<note id>`). */
export interface MemoryGraphDocument {
  id: string;
  title: string | null;
  documentType: string;
  createdAt: string;
  updatedAt: string;
  summary?: string | null;
  url?: string | null;
  /** The project slug, `user` for facts about the owner, `unsorted` for a note without a project. */
  spaceContainerTag?: string | null;
  metadata?: { project?: string | null; scope?: string; pinned?: boolean; archived?: boolean; agent?: string } | null;
  memories: MemoryGraphMemory[];
  [key: string]: unknown;
}

export interface MemoryGraphStats {
  documents: number;
  memories: number;
  edges: { derives: number; updates: number; extends: number };
}

/** `GET /v1/memory/graph`: the whole vault as one graph. `truncated` = the PC cut the oldest notes (8 MB cap). */
export interface MemoryGraphResponse {
  available: boolean;
  documents: MemoryGraphDocument[];
  stats: MemoryGraphStats;
  truncated: boolean;
}

/** `GET /v1/memory/note`: one note for the sheet a graph tap opens. */
export interface MemoryNote {
  id: string;
  title: string;
  project: string | null;
  scope: string;
  date: string | null;
  agent: string;
  essence: string;
  pinned: boolean;
  archived: boolean;
  body: string;
  bodyTruncated: boolean;
  claims: Array<{ subject?: string; predicate?: string; object?: string; kind?: string; confidence?: unknown }>;
  entities: Array<{ name: string; type: string; project: string; aliases: string[] }>;
  links: Array<{ from: string; rel: string; to: string }>;
}

/** The letter the «Изменения» list shows: modified, added, deleted, renamed/copied, unmerged. */
export type GitFileStatus = 'M' | 'A' | 'D' | 'R' | 'C' | 'U';

/** One uncommitted file in a project folder (`GET /v1/git/status`), path relative to the folder. */
export interface GitFileChange {
  path: string;
  status: GitFileStatus;
  /** Already in the PC's index (staged) — the same file can be both staged and edited. */
  staged: boolean;
  /** Never added to git: diffed against /dev/null by the PC. */
  untracked: boolean;
  /** Where a rename/copy came from. */
  old: string | null;
}

/**
 * What is uncommitted in a project folder (`GET /v1/git/status`). Read-only on the PC — `repo:false`
 * means the folder is not a git work tree at all, not "nothing changed".
 */
export interface GitStatus {
  project: { slug: string; name: string; path: string };
  repo: boolean;
  branch: string | null;
  /** Short sha of HEAD (null on a repository without commits). */
  head: string | null;
  /** Commits ahead/behind the upstream branch; null when there is no upstream. */
  ahead: number | null;
  behind: number | null;
  files: GitFileChange[];
  counts: { modified: number; added: number; deleted: number; renamed: number; untracked: number };
  clean: boolean;
  /** The PC capped the list (500 files). */
  truncated: boolean;
}

/** One row of `git diff --stat`: the change count and git's own `++--` drawing. */
export interface GitStatRow {
  path: string;
  changes: number;
  bar: string;
  binary: boolean;
}

/**
 * `git diff -U3` of everything uncommitted, or of one file. `truncated` means the PC cut it at
 * 200 KB; `bytes` is the whole diff's size.
 */
export interface GitDiff {
  project: { slug: string; name: string; path: string };
  /** The file the diff was scoped to, relative to the project folder (null = whole folder). */
  path: string | null;
  stat: GitStatRow[];
  diff: string;
  truncated: boolean;
  bytes: number;
}

/**
 * One scheduled job on the PC (`GET /v1/cron`) — the gateway scheduler's own row, trimmed to what
 * the automation screen shows. Prompts, delivery targets and origin chat ids stay on the PC.
 */
export interface CronJob {
  id: string;
  name: string;
  /** Human schedule ("every day at 3:00am") or the raw cron expression when there is no display. */
  schedule_display: string;
  schedule: { kind?: string; expr?: string; display?: string } | null;
  /** ISO-8601 with the PC's offset; null when the job will not run again (paused, one-shot done). */
  next_run_at: string | null;
  enabled: boolean;
  paused_at: string | null;
  last_run_at: string | null;
  /** The scheduler's own verdict on the last run: ok | error | delivery_failed | … */
  last_status: string | null;
  repeat: { times: number | null; completed: number } | null;
  script: string | null;
  no_agent: boolean;
}

export type CronAction = 'pause' | 'resume' | 'run';

/** What `hermes cron <action> <id>` said on the PC; `ok` is its exit code. */
export interface CronActionResponse {
  ok: boolean;
  stdout_tail: string;
  code: number | null;
  timedOut: boolean;
  id: string;
  action: CronAction;
}

export interface CronJobsPage {
  items: CronJob[];
}

/**
 * One task board on the PC (`GET /v1/kanban`) — a directory in `~/.hermes/kanban/boards`.
 * Read-only: the phone never creates, moves or completes a card.
 */
export interface KanbanBoard {
  slug: string;
  name: string;
  description: string;
  archived: boolean;
  task_count: number;
}

/** The dispatcher's status vocabulary; unknown values from a foreign board still render as-is. */
export type KanbanStatus =
  | 'triage'
  | 'todo'
  | 'ready'
  | 'running'
  | 'review'
  | 'blocked'
  | 'scheduled'
  | 'done'
  | 'archived';

/** One card as the board list shows it. `updated_at` is the newest audit stamp on the PC. */
export interface KanbanTask {
  id: string;
  title: string;
  /** Known status or whatever a foreign board put there — never invented into a column. */
  status: KanbanStatus | string;
  assignee: string | null;
  priority: number;
  created_at: string | null;
  updated_at: string | null;
  parent_count: number;
  child_count: number;
  /** Comments on the card's thread — the number the card badge shows. */
  comment_count: number;
  /**
   * Desktop-board fields (`desktop: true` on the page; absent from an older bridge or when the PC's
   * Hermes could not map the board). Epoch seconds unless noted. Optional on purpose.
   */
  created_at_ts?: number;
  /** Newest non-empty run summary, ≤200 chars on a list card. */
  latest_summary?: string | null;
  /** Start of the CURRENT run — the clock ticks from here, not from `started_at`. */
  current_run_started_at?: number | null;
  last_heartbeat_at?: number | null;
  started_at?: number | null;
  completed_at?: number | null;
  block_kind?: string | null;
  /** Children done / total; null when the card has no children. */
  progress?: { done: number; total: number } | null;
  /** Diagnostics badge; null when the card is healthy. */
  warnings?: KanbanWarnings | null;
  link_counts?: { parents: number; children: number };
  /** List cards carry a ≤200-char body preview (`body_truncated`); the full text is the detail's. */
  body?: string | null;
  body_truncated?: boolean;
  tenant?: string | null;
  skills?: string[] | null;
  workspace_kind?: string;
  age?: {
    created_age_seconds: number | null;
    started_age_seconds: number | null;
    time_to_complete_seconds: number | null;
  };
}

export interface KanbanWarnings {
  count: number;
  kinds: Record<string, number>;
  latest_at: number;
  highest_severity: 'warning' | 'error' | 'critical' | string | null;
}

export interface KanbanPage {
  /** Every board the PC knows, for the switcher. */
  boards: KanbanBoard[];
  /** The board that was read; null only when the PC has no boards at all. */
  board: string | null;
  /** The status filter that was applied, if any. */
  status: string | null;
  items: KanbanTask[];
  /** Per-status totals for the whole board (not just the filtered page). */
  counts: Record<string, number>;
  /** Column order the PC uses. */
  columns: string[];
  /** True when the cards carry the desktop fields above; false = the older, smaller payload. */
  desktop?: boolean;
  /** PC clock (epoch seconds) at answer time — run clocks are `now - current_run_started_at`. */
  now?: number;
  tenants?: string[];
  /** Known profiles (on disk or holding a card) — lanes and the assignee picker. */
  assignees?: string[];
  /** Highest `task_events.id` seen; null when the desktop fields are unavailable. */
  latest_event_id?: number | null;
}

export interface KanbanComment {
  id: number;
  author: string;
  body: string;
  created_at: string | null;
  created_at_ts?: number;
}

/** The most recent run that left a summary — what the worker said it did. */
export interface KanbanRun {
  summary: string;
  outcome: string | null;
  status: string | null;
  ended_at: string | null;
}

/** One `task_runs` row — an attempt (desktop shape; epoch seconds). */
export interface KanbanRunRow {
  id: number;
  task_id: string;
  profile: string | null;
  step_key: string | null;
  status: string;
  started_at: number;
  ended_at: number | null;
  outcome: string | null;
  summary: string | null;
  error: string | null;
  last_heartbeat_at: number | null;
  metadata: unknown;
}

export interface KanbanEvent {
  id: number;
  task_id: string;
  kind: string;
  payload: unknown;
  created_at: number;
  run_id: number | null;
}

/** A recovery step the PC's diagnostics suggest (`reclaim`, `unblock`, `cli_hint`, `reassign`, …). */
export interface KanbanDiagnosticAction {
  kind: string;
  label: string;
  suggested?: boolean;
  payload?: { command?: string } | null;
  [k: string]: unknown;
}

export interface KanbanDiagnostic {
  kind: string;
  severity: 'warning' | 'error' | 'critical' | string;
  title: string;
  detail: string;
  count?: number;
  first_seen_at?: number;
  last_seen_at?: number;
  actions?: KanbanDiagnosticAction[];
  [k: string]: unknown;
}

/** Attachment metadata only — the PC's file path never leaves the PC. */
export interface KanbanAttachment {
  id: number;
  task_id: string;
  filename: string;
  content_type: string | null;
  size: number;
  uploaded_by: string | null;
  created_at: number;
}

/** `GET /v1/kanban/{board}/{task}/log` — the tail of the worker's log. */
export interface KanbanLog {
  board: string;
  task_id: string;
  /** False for a card that never ran (not an error). */
  exists: boolean;
  size_bytes: number;
  content: string;
  /** True when `content` is only the end of a longer log. */
  truncated: boolean;
}

export interface KanbanTaskRef {
  id: string;
  title: string;
  status: string;
}

export interface KanbanTaskDetail {
  board: string;
  task: KanbanTask & {
    body: string | null;
    body_truncated: boolean;
    created_by: string | null;
    result: string | null;
    last_failure_error: string | null;
    block_kind: string | null;
    completion_contract: string | null;
    /** Desktop meta rows (absent from an older bridge). */
    workspace_path?: string | null;
    block_recurrences?: number | null;
    consecutive_failures?: number | null;
    worker_pid?: number | null;
    model_override?: string | null;
    provider_override?: string | null;
    reasoning_effort?: string | null;
  };
  last_run: KanbanRun | null;
  comments: KanbanComment[];
  parents: KanbanTaskRef[];
  children: KanbanTaskRef[];
  columns: string[];
  /** Desktop sections (see `KanbanPage.desktop`); absent from an older bridge. */
  desktop?: boolean;
  /** Newest ≤200 events, oldest first. */
  events?: KanbanEvent[];
  /** Newest ≤100 runs, oldest first. */
  runs?: KanbanRunRow[];
  diagnostics?: KanbanDiagnostic[];
  attachments?: KanbanAttachment[];
  links?: { parents: string[]; children: string[] };
  link_tasks?: KanbanTaskRef[];
  child_results?: (KanbanTaskRef & { latest_summary: string | null; result: string | null })[];
  /** Sections the PC could not read (the rest is still valid), e.g. `['attachments']`. */
  degraded?: string[];
}

/**
 * What `POST /v1/kanban/{board}/{task}/comment|status` and `POST /v1/kanban/{board}/tasks` answer:
 * `ok` is the PC CLI's exit status (a refusal is `ok:false` with the CLI's own words in
 * `stdout_tail`, not an HTTP error). `taskId` is the new card's id after a create.
 */
export interface KanbanActionResponse {
  ok: boolean;
  stdout_tail: string;
  code: number | null;
  timedOut: boolean;
  taskId: string | null;
  board: string;
  action: 'comment' | 'status' | 'create';
  /** Create only: the idempotency key was seen before; `taskId` is the card made by the first request. */
  duplicate?: boolean;
  /** Status moves only: where the card was and where it was asked to go. */
  from?: string;
  to?: string;
}

/** Body of `POST /v1/kanban/{board}/{task}/status`: only unlocked targets (`ready|blocked|done|archived`). */
export interface KanbanStatusRequest {
  to: string;
  note?: string;
}

/** Body of `POST /v1/kanban/{board}/tasks`. */
export interface KanbanCreateRequest {
  title: string;
  body?: string;
  assignee?: string;
  priority?: number;
  parent?: string | string[];
  /** A rough idea: the specifier agent rewrites it into a proper card. */
  triage?: boolean;
  /** The phone's outbox id: a repeat with the same key answers the first card (`duplicate: true`), no second card. */
  idempotency_key?: string;
}

export interface KanbanAssignee {
  name: string;
  onDisk: boolean;
  counts: Record<string, number>;
}

/** `GET /v1/kanban/assignees` — who a new card can be given to. */
export interface KanbanAssigneesResponse {
  ok: boolean;
  items: KanbanAssignee[];
  stdout_tail: string;
  code: number | null;
  timedOut: boolean;
}

export interface PairCompleteRequest {
  code: string;
  pairId?: string;
  deviceName: string;
  platform: string;
  appVersion: string;
}

export interface HubInfo {
  displayName: string;
  hubId: string;
  addresses?: string[];
}

export interface PairCompleteResponse {
  deviceId: string;
  deviceToken: string;
  tokenType: 'Bearer';
  expiresAt: string | null;
  hub: HubInfo;
}

/** One-tap pairing: the phone asks, the PC owner taps Allow on https://127.0.0.1:8097/pair. */
export interface PairRequestResponse {
  requestId: string;
  /** Shown on both screens so the owner approves the right phone. */
  confirm: string;
  expiresAt: string;
  hub: HubInfo;
}

export type PairRequestStatus =
  | { status: 'pending' | 'denied' | 'expired' }
  | ({ status: 'approved' } & PairCompleteResponse);

export interface SendResponse {
  accepted: boolean;
  duplicate?: boolean;
  chatId?: string;
  sessionId?: string;
  messageId: string;
}

// ── WebSocket ──────────────────────────────────────────────────────────────

export interface WsServerHello {
  type: 'server.hello';
  apiVersion: number;
  cursor: number;
  serverTime: string;
  /** T16: new token if the old one was rotated. */
  token?: string;
  tokenExpiresAt?: string;
}
export interface WsStatusSnapshot {
  type: 'status.snapshot';
  working: string[];
  /** The PC's dashboard theme id, so a freshly connected phone starts on it (see `WsThemeChanged`). */
  theme?: string;
}

/**
 * The PC's dashboard theme changed while this phone is connected. `theme` is the PC's own id
 * (Hermes Teal, Midnight, Ember, …); the app maps it onto the nearest local palette
 * (`src/theme/pc.ts`) and applies it live — no restart, no re-pair.
 */
export interface WsThemeChanged {
  type: 'theme.changed';
  theme: string;
  at: string;
}
export interface WsMessageCreated {
  type: 'message.created';
  sessionId: string;
  message: Message;
  replay?: boolean;
}
export interface WsSessionUpdated {
  type: 'session.updated';
  sessionId: string;
  status: 'working' | 'idle';
  lastMessage: Message | null;
  at: string;
}
export interface WsPong {
  type: 'pong';
  ts: number;
}

export interface WsPresenceUpdated {
  type: 'presence.updated';
  state: string | null;
  current_block: string | null;
  last_kick: KickEvent | null;
  last_brief: BriefEvent | null;
  avatar: unknown | null;
  updated_at: string | null;
}

export interface KickEvent {
  text: string;
  ts: string;
  notification_id?: number;
}

export interface BriefEvent {
  text: string;
  ts: string;
}

/**
 * Shape of the presence state in the phone's mirror (always the latest, or null).
 * The PC's ``presence.json`` is the source of truth.
 */
export interface PresenceData {
  state: string | null;
  current_block: string | null;
  last_kick: KickEvent | null;
  last_brief: BriefEvent | null;
  avatar: unknown | null;
  updated_at: string | null;
}
export interface WsError {
  type: 'error';
  code: string;
  message?: string;
}

/** Ephemeral gateway output (streaming preview, tool progress, command reply) — never persisted. */
export interface WsLiveUpdate {
  type: 'live.update';
  chatId: string;
  sessionId: string | null;
  liveId: string;
  text: string;
  final: boolean;
  at: string;
}
export interface WsLiveRemove {
  type: 'live.remove';
  chatId: string;
  sessionId: string | null;
  liveId: string;
  at: string;
}

/**
 * One spoken reply the PC synthesized for this chat (auto-TTS or the `text_to_speech` tool).
 * Ephemeral on purpose: state.db has no row for it, so it is not history — `path` points into the
 * PC's Hermes cache and is fetched through `BridgeClient.mediaSource` (token + active address).
 */
export interface WsVoiceReply {
  type: 'voice.reply';
  chatId: string;
  sessionId: string | null;
  liveId: string;
  path: string;
  name: string;
  mime: string;
  caption: string;
  at: string;
}

export interface WsApprovalRequest {
  type: 'approval.request';
  id: string;
  kind: 'exec' | 'slash' | 'clarify';
  sessionKey: string;
  chatId: string;
  title: string;
  text: string;
  command: string | null;
  actions: ApprovalAction[];
  createdAt: number;
  expiresAt: number | null;
}
export interface WsApprovalResolved {
  type: 'approval.resolved';
  id: string;
  choice: string;
  sessionKey: string;
  chatId: string;
}

/**
 * MATE-A3: the PC's agent asks THIS phone to do something (`phone_notify|ask|speak|timer|open_url|location`). The
 * phone answers on the same socket with `phone.ack` right away and `phone.result` when done (see src/phoneTools).
 * `args` are the server's normalized arguments; `ttlMs` is how long the agent is willing to wait.
 */
export interface WsPhoneCmd {
  type: 'phone.cmd';
  id: string;
  tool: string;
  args: unknown;
  ttlMs: number;
}

export type WsServerEvent =
  | WsApprovalRequest
  | WsApprovalResolved
  | WsPhoneCmd
  | WsLiveUpdate
  | WsLiveRemove
  | WsVoiceReply
  | WsServerHello
  | WsStatusSnapshot
  | WsThemeChanged
  | WsMessageCreated
  | WsSessionUpdated
  | WsPong
  | WsPresenceUpdated
  | WsError;
