/**
 * Pure, testable mirror of the PC's state.db as seen by the phone.
 * Every mutation goes through these functions; React only holds the resulting object.
 */
import type {
  ApprovalRequest,
  Attachment,
  Message,
  PresenceData,
  Session,
  SessionStatus,
  WsLiveUpdate,
  WsPresenceUpdated,
  WsServerEvent,
  WsVoiceReply,
} from './types';

/**
 * `queued` — the PC is away; the message waits in the durable queue ("Ждёт ПК").
 * `sending` — in flight right now. `sent` — the PC accepted it, waiting for state.db to show the row.
 * `failed` — rejected (or an upload that cannot be retried blind); the user decides retry/discard.
 */
export type OutboxState = 'queued' | 'sending' | 'sent' | 'failed';

export interface OutboxItem {
  clientMessageId: string;
  /** New phone chat (no session yet) — or the phone chat of a phone session. */
  chatId: string | null;
  /** Existing session being continued (any source). */
  sessionId: string | null;
  text: string;
  /** Files sent with the message (shown on the pending bubble; resent on retry). */
  attachments?: Attachment[];
  state: OutboxState;
  /** Delivery attempts so far (persisted: an interrupted send comes back as `queued`). */
  attempts: number;
  createdAt: number;
  /** Mirror cursor when queued — only later user messages can confirm it. */
  afterId: number;
  error?: string;
}

/** Ephemeral gateway output shown in a chat until the real (persisted) message replaces it. */
export interface LiveItem {
  liveId: string;
  chatId: string;
  sessionId: string | null;
  text: string;
  final: boolean;
  at: number;
  /** Arrived while the agent was running (stream preview / tool progress) vs. a standalone reply (/model…). */
  duringTurn: boolean;
}

/**
 * A spoken reply the PC synthesized for this chat. Not persisted anywhere (state.db holds the
 * text), so it lives only as long as the app's mirror — the audio file itself is in the PC's cache.
 */
export interface VoiceReply {
  liveId: string;
  chatId: string;
  sessionId: string | null;
  /** Cache path on the PC; the screen turns it into an authenticated media URL. */
  path: string;
  name: string;
  mime: string;
  caption: string;
  at: number;
}

export interface MirrorState {
  /** Newest first. */
  sessions: Session[];
  /** Only sessions the user opened are kept here (bounded memory). */
  messages: Record<string, Message[]>;
  working: Record<string, true>;
  /** Highest message id applied — sent as `since` on reconnect. */
  cursor: number;
  outbox: OutboxItem[];
  live: LiveItem[];
  /** Voice notes the PC spoke in a chat (newest kept, bounded). */
  voice: VoiceReply[];
  /** A message arrived for a session we do not list yet → caller should refetch the list. */
  needsSessionRefresh: boolean;
  /** Latest Mate presence state from the PC mirror (presence.json). */
  presence: PresenceData | null;
  /** The PC's dashboard theme id (``status.snapshot`` on connect, then ``theme.changed``). */
  theme: string | null;
  /** Cards the PC is waiting on (exec approval / slash confirm / clarify), oldest first. */
  approvals: ApprovalRequest[];
}

export const emptyMirror: MirrorState = {
  sessions: [],
  messages: {},
  working: {},
  cursor: 0,
  outbox: [],
  live: [],
  voice: [],
  needsSessionRefresh: false,
  presence: null,
  theme: null,
  approvals: [],
};

/** The stream consumer appends a typing cursor (" ▉") to previews. */
export function stripCursor(text: string): string {
  return text.replace(/\s*▉\s*$/u, '');
}

const norm = (t: string) => stripCursor(t).replace(/\s+/g, ' ').trim();

function sessionForChat(st: MirrorState, chatId: string): string | null {
  return st.sessions.find((s) => s.chatId === chatId)?.id ?? null;
}

function applyLive(st: MirrorState, ev: WsLiveUpdate): MirrorState {
  const sid = ev.sessionId ?? sessionForChat(st, ev.chatId);
  const text = stripCursor(ev.text);
  // Persisted copy already here (DB poll beat the final edit) → nothing to preview.
  const persisted = sid ? st.messages[sid] : undefined;
  if (ev.final && persisted?.some((m) => m.role === 'assistant' && norm(m.content) === norm(text))) {
    return { ...st, live: st.live.filter((l) => l.liveId !== ev.liveId) };
  }
  const prev = st.live.find((l) => l.liveId === ev.liveId);
  const item: LiveItem = {
    liveId: ev.liveId,
    chatId: ev.chatId,
    sessionId: sid,
    text,
    final: ev.final,
    at: prev?.at ?? (Date.parse(ev.at) || Date.now()),
    duringTurn: prev?.duringTurn ?? (sid ? Boolean(st.working[sid]) : true),
  };
  return { ...st, live: [...st.live.filter((l) => l.liveId !== ev.liveId), item] };
}

function belongs(
  l: { sessionId: string | null; chatId: string },
  sessionId: string | null | undefined,
  chatId: string | null | undefined,
): boolean {
  return (sessionId != null && l.sessionId === sessionId) || (chatId != null && l.chatId === chatId);
}

/** Drop previews that the persisted assistant message now covers. */
function consumeLive(st: MirrorState, m: Message): MirrorState {
  if (m.role !== 'assistant' || !m.content.trim() || !st.live.length) return st;
  const chatId = st.sessions.find((s) => s.id === m.sessionId)?.chatId ?? null;
  const content = norm(m.content);
  const keep = st.live.filter((l) => {
    if (!belongs(l, m.sessionId, chatId)) return true;
    const t = norm(l.text);
    return !(t && (content === t || content.startsWith(t)));
  });
  return keep.length === st.live.length ? st : { ...st, live: keep };
}

export function liveFor(st: MirrorState, chatId: string | null | undefined, sessionId: string | null | undefined): LiveItem[] {
  return st.live.filter((l) => belongs(l, sessionId, chatId)).sort((a, b) => a.at - b.at);
}

/** Keep the newest handful per chat: a spoken reply is a turn's companion, not an archive. */
const MAX_VOICE_PER_CHAT = 20;

function applyVoice(st: MirrorState, ev: WsVoiceReply): MirrorState {
  const item: VoiceReply = {
    liveId: ev.liveId, chatId: ev.chatId, sessionId: ev.sessionId, path: ev.path,
    name: ev.name, mime: ev.mime, caption: ev.caption || '', at: Date.parse(ev.at) || Date.now(),
  };
  // A repeated frame for the same id replaces the old copy, never duplicates.
  const others = st.voice.filter((v) => v.liveId !== ev.liveId);
  const mine = [...others.filter((v) => v.chatId === ev.chatId), item].slice(-MAX_VOICE_PER_CHAT);
  return { ...st, voice: [...others.filter((v) => v.chatId !== ev.chatId), ...mine] };
}

export function voiceFor(st: MirrorState, chatId: string | null | undefined, sessionId: string | null | undefined): VoiceReply[] {
  return st.voice.filter((v) => belongs(v, sessionId, chatId)).sort((a, b) => a.at - b.at);
}

const MAX_MESSAGES_PER_SESSION = 1000;

function ts(s: Session): number {
  const t = s.updatedAt ? Date.parse(s.updatedAt) : NaN;
  return Number.isFinite(t) ? t : 0;
}

export function sortSessions(list: Session[]): Session[] {
  return [...list].sort((a, b) => ts(b) - ts(a));
}

/** Union by id (incoming wins), sorted ascending, capped. */
export function mergeMessages(existing: Message[] | undefined, incoming: Message[]): Message[] {
  if (!incoming.length) return existing ?? [];
  const byId = new Map<number, Message>();
  for (const m of existing ?? []) byId.set(m.id, m);
  for (const m of incoming) byId.set(m.id, m);
  const out = [...byId.values()].sort((a, b) => a.id - b.id);
  return out.length > MAX_MESSAGES_PER_SESSION ? out.slice(-MAX_MESSAGES_PER_SESSION) : out;
}

function withStatus(s: Session, working: Record<string, true>): Session {
  const status: SessionStatus = working[s.id] ? 'working' : s.endedAt ? 'ended' : 'idle';
  return status === s.status ? s : { ...s, status };
}

/** Replace the list from REST (first page) — keeps live status from the socket. */
export function setSessions(st: MirrorState, items: Session[], append = false): MirrorState {
  const merged = new Map<string, Session>();
  if (append) for (const s of st.sessions) merged.set(s.id, s);
  for (const s of items) merged.set(s.id, s);
  if (!append) {
    // Keep sessions we know about that the page did not include only if they are newer (live arrivals).
    const oldest = items.length ? Math.min(...items.map(ts)) : Infinity;
    for (const s of st.sessions) if (!merged.has(s.id) && ts(s) > oldest) merged.set(s.id, s);
  }
  const working = { ...st.working };
  for (const s of items) {
    if (s.status === 'working') working[s.id] = true;
  }
  return {
    ...st,
    working,
    sessions: sortSessions([...merged.values()].map((s) => withStatus(s, working))),
    needsSessionRefresh: false,
  };
}

export function upsertSession(st: MirrorState, s: Session): MirrorState {
  const rest = st.sessions.filter((x) => x.id !== s.id);
  return { ...st, sessions: sortSessions([withStatus(s, st.working), ...rest]) };
}

export function setMessages(st: MirrorState, sessionId: string, msgs: Message[], status?: 'working' | 'idle'): MirrorState {
  const merged = mergeMessages(st.messages[sessionId], msgs);
  const maxId = merged.length ? merged[merged.length - 1]!.id : 0;
  let next: MirrorState = { ...st, messages: { ...st.messages, [sessionId]: merged } };
  if (st.cursor === 0) next.cursor = maxId; // first data: start live sync from here
  if (status) next = applyStatus(next, sessionId, status);
  for (const m of msgs) next = consumeLive(next, m);
  return reconcileOutbox(next);
}

function applyStatus(st: MirrorState, sessionId: string, status: 'working' | 'idle'): MirrorState {
  const working = { ...st.working };
  if (status === 'working') working[sessionId] = true;
  else delete working[sessionId];
  const chatId = st.sessions.find((s) => s.id === sessionId)?.chatId ?? null;
  // Turn over: stream previews and tool progress are done; the persisted reply is what stays.
  const live =
    status === 'idle' ? st.live.filter((l) => !(l.duringTurn && belongs(l, sessionId, chatId))) : st.live;
  return {
    ...st,
    working,
    live,
    sessions: st.sessions.map((s) => (s.id === sessionId ? withStatus(s, working) : s)),
  };
}

function previewOf(m: Message): string | null {
  if (m.role !== 'user' && m.role !== 'assistant') return null;
  const t = m.content.trim();
  return t ? t.slice(0, 200) : null;
}

function touchSession(st: MirrorState, m: Message): MirrorState {
  const idx = st.sessions.findIndex((s) => s.id === m.sessionId);
  if (idx < 0) return { ...st, needsSessionRefresh: true };
  const s = st.sessions[idx]!;
  const preview = previewOf(m);
  const updated: Session = {
    ...s,
    messageCount: s.messageCount + 1,
    updatedAt: m.createdAt ?? s.updatedAt,
    ...(preview ? { preview, lastRole: m.role } : {}),
  };
  const rest = st.sessions.filter((_, i) => i !== idx);
  return { ...st, sessions: sortSessions([updated, ...rest]) };
}

/** Replace the whole pending list (REST `/v1/pending` after a reconnect). */
export function setApprovals(st: MirrorState, items: ApprovalRequest[]): MirrorState {
  const seen = new Set<string>();
  const approvals = items
    .filter((a) => (seen.has(a.id) ? false : (seen.add(a.id), true)))
    .sort((a, b) => a.createdAt - b.createdAt);
  return { ...st, approvals };
}

/** Upsert one card; a repeated event for the same id replaces the old copy, never duplicates. */
export function applyApprovalRequest(st: MirrorState, req: ApprovalRequest): MirrorState {
  const rest = st.approvals.filter((a) => a.id !== req.id);
  return { ...st, approvals: [...rest, req].sort((a, b) => a.createdAt - b.createdAt) };
}

export function dropApproval(st: MirrorState, id: string): MirrorState {
  return st.approvals.some((a) => a.id === id) ? { ...st, approvals: st.approvals.filter((a) => a.id !== id) } : st;
}

/** Cards that belong to a chat: phone chats by id, foreign sessions via their `r_<sid>` route. */
export function approvalsFor(st: MirrorState, chatId: string | null, sessionId?: string): ApprovalRequest[] {
  const keys = new Set<string>();
  if (chatId) keys.add(chatId);
  if (sessionId) keys.add(`r_${sessionId}`);
  return st.approvals.filter((a) => keys.has(a.chatId));
}

export function applyEvent(st: MirrorState, ev: WsServerEvent): MirrorState {
  switch (ev.type) {
    case 'server.hello':
      // Nothing synced yet → start from the server's head; otherwise the replay advances us.
      return st.cursor === 0 ? { ...st, cursor: ev.cursor } : st;
    case 'status.snapshot': {
      const working: Record<string, true> = {};
      for (const id of ev.working) working[id] = true;
      return {
        ...st,
        working,
        sessions: st.sessions.map((s) => withStatus(s, working)),
        // A bridge from before the theme feature sends no `theme` — keep whatever we had.
        theme: ev.theme ?? st.theme,
      };
    }
    case 'theme.changed':
      // The PC's dashboard theme moved. The palette choice belongs to ThemeContext; the mirror
      // only remembers the id so a re-render (or a reconnect) has the latest one.
      return ev.theme && ev.theme !== st.theme ? { ...st, theme: ev.theme } : st;
    case 'approval.request':
      return applyApprovalRequest(st, {
        id: ev.id, kind: ev.kind, sessionKey: ev.sessionKey, chatId: ev.chatId, title: ev.title,
        text: ev.text, command: ev.command, actions: ev.actions, createdAt: ev.createdAt, expiresAt: ev.expiresAt,
      });
    case 'approval.resolved':
      return dropApproval(st, ev.id);
    case 'live.update':
      return applyLive(st, ev);
    case 'live.remove':
      return { ...st, live: st.live.filter((l) => l.liveId !== ev.liveId) };
    case 'voice.reply':
      return applyVoice(st, ev);
    case 'message.created': {
      const m = ev.message;
      if (m.id <= st.cursor && st.messages[m.sessionId]?.some((x) => x.id === m.id)) return st;
      let next: MirrorState = { ...st, cursor: Math.max(st.cursor, m.id) };
      if (next.messages[m.sessionId]) {
        next = { ...next, messages: { ...next.messages, [m.sessionId]: mergeMessages(next.messages[m.sessionId], [m]) } };
      }
      next = touchSession(next, m);
      next = consumeLive(next, m);
      return reconcileOutbox(next);
    }
    case 'session.updated': {
      let next = applyStatus(st, ev.sessionId, ev.status);
      if (ev.lastMessage) {
        next = { ...next, cursor: Math.max(next.cursor, ev.lastMessage.id) };
        if (next.messages[ev.sessionId]) {
          next = {
            ...next,
            messages: { ...next.messages, [ev.sessionId]: mergeMessages(next.messages[ev.sessionId], [ev.lastMessage]) },
          };
        }
        next = consumeLive(next, ev.lastMessage);
      }
      if (!next.sessions.some((s) => s.id === ev.sessionId)) next = { ...next, needsSessionRefresh: true };
      return next;
    }
    case 'presence.updated':
      return {
        ...st,
        presence: {
          state: ev.state,
          current_block: ev.current_block,
          last_kick: ev.last_kick,
          last_brief: ev.last_brief,
          avatar: ev.avatar,
          updated_at: ev.updated_at,
        },
      };
    default:
      return st;
  }
}

// ── outbox (optimistic phone → PC messages) ──────────────────────────────────

/** A queued message older than this is stale: the PC was away for a day and the user has moved on. */
export const OUTBOX_TTL_MS = 24 * 60 * 60 * 1000;
/** Hard cap on the queue (oldest go first). */
export const OUTBOX_MAX = 50;

/** Drop expired entries and cap the size — `protect` is the item being (re)queued right now. */
export function pruneOutbox(
  st: MirrorState,
  now = Date.now(),
  ttlMs = OUTBOX_TTL_MS,
  max = OUTBOX_MAX,
  protect?: string,
): MirrorState {
  let keep = st.outbox.filter((o) => o.clientMessageId === protect || now - o.createdAt <= ttlMs);
  while (keep.length > max) {
    const victim = [...keep]
      .filter((o) => o.clientMessageId !== protect)
      .sort((a, b) => a.createdAt - b.createdAt)[0];
    if (!victim) break;
    keep = keep.filter((o) => o.clientMessageId !== victim.clientMessageId);
  }
  return keep.length === st.outbox.length ? st : { ...st, outbox: keep };
}

export function enqueue(
  st: MirrorState,
  item: Omit<OutboxItem, 'state' | 'createdAt' | 'afterId' | 'attempts'> & { state?: OutboxState },
  now = Date.now(),
): MirrorState {
  const prev = st.outbox.find((o) => o.clientMessageId === item.clientMessageId);
  const entry: OutboxItem = {
    ...item,
    state: item.state ?? 'sending',
    createdAt: prev?.createdAt ?? now,
    afterId: prev?.afterId ?? st.cursor,
    attempts: prev?.attempts ?? 0,
  };
  // A new message from the user retires earlier standalone replies (e.g. the /model listing) in that chat.
  const live = st.live.filter((l) => l.duringTurn || !belongs(l, item.sessionId, item.chatId));
  const outbox = [...st.outbox.filter((o) => o.clientMessageId !== item.clientMessageId), entry];
  return pruneOutbox({ ...st, live, outbox }, now, OUTBOX_TTL_MS, OUTBOX_MAX, entry.clientMessageId);
}

export function markOutbox(st: MirrorState, clientMessageId: string, state: OutboxState, error?: string): MirrorState {
  return {
    ...st,
    outbox: st.outbox.map((o) =>
      o.clientMessageId === clientMessageId
        ? {
            ...o,
            state,
            error,
            // Every hop into "sending" is one delivery attempt; persists across restarts.
            attempts: state === 'sending' && o.state !== 'sending' ? o.attempts + 1 : o.attempts,
          }
        : o,
    ),
  };
}

export function dropOutbox(st: MirrorState, clientMessageId: string): MirrorState {
  return { ...st, outbox: st.outbox.filter((o) => o.clientMessageId !== clientMessageId) };
}

/** Replace the whole queue (hydrating the durable store after a cold start). */
export function setOutbox(st: MirrorState, items: OutboxItem[]): MirrorState {
  return { ...st, outbox: items };
}

/** Accepted items disappear once state.db holds the same user text in that chat's session. */
export function reconcileOutbox(st: MirrorState): MirrorState {
  if (!st.outbox.length) return st;
  const chatToSession = new Map<string, string>();
  for (const s of st.sessions) if (s.chatId) chatToSession.set(s.chatId, s.id);
  const consumed = new Set<number>();
  const keep = st.outbox.filter((o) => {
    if (o.state === 'failed') return true;
    const sid = o.sessionId ?? (o.chatId ? chatToSession.get(o.chatId) : undefined);
    const msgs = sid ? st.messages[sid] : undefined;
    if (!msgs) return true;
    const users = msgs.filter((m) => m.role === 'user' && m.id > o.afterId && !consumed.has(m.id));
    // Exact text first; otherwise any user message stored after we sent (Gateway may decorate text).
    const hit =
      users.find((m) => m.content.trim() === o.text.trim()) ??
      (o.state === 'sent'
        ? users.find((m) => m.createdAt != null && Date.parse(m.createdAt) >= o.createdAt - 2_000)
        : undefined);
    if (!hit) return true;
    consumed.add(hit.id);
    return false;
  });
  return keep.length === st.outbox.length ? st : { ...st, outbox: keep };
}

export function outboxFor(st: MirrorState, chatId: string | null | undefined, sessionId?: string | null): OutboxItem[] {
  return st.outbox.filter(
    (o) => (sessionId != null && o.sessionId === sessionId) || (chatId != null && o.chatId === chatId),
  );
}

export function findSessionByChat(st: MirrorState, chatId: string): Session | undefined {
  return st.sessions.find((s) => s.chatId === chatId && s.source === 'phone');
}
