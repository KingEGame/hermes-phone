/**
 * Pure helpers behind «Память → Граф»: parse the PC's `/v1/memory/graph` answer, build the project chips,
 * speak the postMessage protocol of the WebView page (`web/memory-graph/protocol.ts` is the page's side),
 * and shape a vault note for the sheet a tap opens. No network, no React — unit-tested in Node.
 *
 * The auth token never enters the WebView: RN fetches the graph itself and only hands over the JSON.
 */
import type { MemoryGraphDocument, MemoryGraphResponse, MemoryNote } from '../bridge/types';

/** The owner's own facts (`spaceContainerTag: 'user'`) and notes without a project get a readable chip. */
const TAG_LABELS: Record<string, string> = { user: 'Обо мне', unsorted: 'Без проекта' };

// ── the answer ───────────────────────────────────────────────────────────────

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function count(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0;
}

/**
 * What the PC sent, made safe to hand to the page: documents without an id or a `memories` array are dropped
 * (the page ignores them anyway), and a missing `available` means «yes» — only an explicit `false` is a PC
 * with no vault at all. Stats are recomputed when the PC left them out.
 */
export function parseGraphResponse(raw: unknown): MemoryGraphResponse {
  const body = isRecord(raw) ? raw : {};
  const documents = Array.isArray(body.documents)
    ? body.documents.filter(
        (d): d is MemoryGraphDocument => isRecord(d) && typeof d.id === 'string' && d.id !== '' && Array.isArray(d.memories),
      )
    : [];
  const s = isRecord(body.stats) ? body.stats : {};
  const e = isRecord(s.edges) ? s.edges : {};
  const memories = documents.reduce((n, d) => n + d.memories.length, 0);
  return {
    available: body.available !== false,
    documents,
    stats: {
      documents: s.documents === undefined ? documents.length : count(s.documents),
      memories: s.memories === undefined ? memories : count(s.memories),
      edges: { derives: count(e.derives), updates: count(e.updates), extends: count(e.extends) },
    },
    truncated: body.truncated === true,
  };
}

/** Query for `client.memoryGraph`: the app leaves the forgotten notes out unless the owner asks (archive > live notes). */
export function graphRequest(showForgotten: boolean): { archived: 0 | 1 } {
  return { archived: showForgotten ? 1 : 0 };
}

/** The strip's one-line size: «2 070 заметок · 11 900 фактов». */
export function graphSummary(g: Pick<MemoryGraphResponse, 'documents' | 'stats'>): string {
  const docs = g.documents.length;
  const mems = g.documents.reduce((n, d) => n + d.memories.length, 0);
  return `${spaced(docs)} ${plural(docs, 'заметка', 'заметки', 'заметок')} · ${spaced(mems)} ${plural(mems, 'факт', 'факта', 'фактов')}`;
}

/** The notice under the chips when the PC cut the answer (8 MB cap), null when everything is shown. */
export function truncatedNotice(g: Pick<MemoryGraphResponse, 'truncated'>): string | null {
  return g.truncated ? 'Показаны не все заметки: ответ ПК урезан по размеру, самые старые не вошли.' : null;
}

function spaced(n: number): string {
  return String(Math.trunc(n)).replace(/\B(?=(\d{3})+(?!\d))/g, '\u00a0');
}

/** Russian plural form: 1 заметка, 3 заметки, 5/11/12 заметок. */
export function plural(n: number, one: string, few: string, many: string): string {
  const a = Math.abs(n) % 100;
  const b = a % 10;
  if (a > 10 && a < 20) return many;
  if (b === 1) return one;
  if (b >= 2 && b <= 4) return few;
  return many;
}

// ── project chips ────────────────────────────────────────────────────────────

/**
 * The key the page filters on — the same rule as `projectOf` in `web/memory-graph/protocol.ts`
 * (`metadata.project`, else the document's `spaceContainerTag`); graph.test.ts pins both together.
 */
export function documentProject(doc: Pick<MemoryGraphDocument, 'metadata' | 'spaceContainerTag'>): string | null {
  const meta = doc.metadata?.project;
  if (typeof meta === 'string' && meta) return meta;
  return doc.spaceContainerTag || null;
}

export interface ProjectChip {
  /** What goes into `graph.filter`. */
  key: string;
  label: string;
  count: number;
}

export function projectLabel(key: string): string {
  return TAG_LABELS[key] ?? key;
}

/** One chip per project in the answer, biggest first (ties alphabetical, so the row does not jump on reload). */
export function projectChips(docs: ReadonlyArray<Pick<MemoryGraphDocument, 'metadata' | 'spaceContainerTag'>>): ProjectChip[] {
  const counts = new Map<string, number>();
  for (const d of docs) {
    const key = documentProject(d);
    if (key) counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([key, n]) => ({ key, label: projectLabel(key), count: n }))
    .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));
}

/** Tap on a chip: add or remove the project from the selection. */
export function toggleProject(selected: readonly string[], key: string): string[] {
  return selected.includes(key) ? selected.filter((k) => k !== key) : [...selected, key];
}

/** Selection → what the page expects: null (every project) when nothing is picked. */
export function filterMessage(selected: readonly string[]): string {
  return JSON.stringify({ type: 'graph.filter', projects: selected.length > 0 ? [...selected] : null });
}

// ── search highlight ─────────────────────────────────────────────────────────

/** Search hits are vault note ids (`hermes-…`); graph documents are `note:<id>`. */
export function highlightIds(hitIds: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of hitIds) {
    const id = raw.trim();
    if (!id) continue;
    const doc = id.startsWith('note:') ? id : `note:${id}`;
    if (seen.has(doc)) continue;
    seen.add(doc);
    out.push(doc);
  }
  return out;
}

/** How many of the highlighted notes are really on the graph (the filter or the archive switch may hide some). */
export function visibleHighlightCount(ids: readonly string[], docs: ReadonlyArray<Pick<MemoryGraphDocument, 'id'>>): number {
  if (ids.length === 0) return 0;
  const want = new Set(ids);
  let n = 0;
  for (const d of docs) if (want.has(d.id)) n += 1;
  return n;
}

export function highlightMessage(ids: readonly string[]): string {
  return JSON.stringify({ type: 'graph.highlight', ids: [...ids] });
}

export function dataMessage(g: MemoryGraphResponse): string {
  return JSON.stringify({ type: 'graph.data', data: g });
}

// ── WebView → RN ─────────────────────────────────────────────────────────────

export type GraphEvent =
  | { type: 'ready' }
  | { type: 'node.tap'; id: string }
  | { type: 'error'; message: string };

/** What the page said (`event.nativeEvent.data`); anything we do not understand is null. */
export function parseGraphEvent(raw: unknown): GraphEvent | null {
  let msg: unknown = raw;
  if (typeof raw === 'string') {
    try {
      msg = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!isRecord(msg) || typeof msg.type !== 'string') return null;
  switch (msg.type) {
    case 'ready':
      return { type: 'ready' };
    case 'node.tap': {
      const id = typeof msg.id === 'string' ? msg.id.trim() : '';
      return id ? { type: 'node.tap', id } : null;
    }
    case 'error':
      return { type: 'error', message: typeof msg.message === 'string' ? msg.message : 'Граф не отрисовался' };
    default:
      return null;
  }
}

/** The WebView may only ever show its own page: nothing is allowed to navigate away from it. */
export function allowNavigation(url: string | null | undefined): boolean {
  const u = (url ?? '').trim().toLowerCase();
  return u === '' || u === 'about:blank';
}

/** `originWhitelist` for the WebView — the page loads from a string, so only `about:blank` is an origin. */
export const GRAPH_ORIGIN_WHITELIST: string[] = ['about:blank'];

// ── the note sheet ───────────────────────────────────────────────────────────

export interface NoteSection {
  title: string;
  lines: string[];
}

export interface NoteView {
  title: string;
  /** «myproject · 18 Nov 2026 · hermes · закреплена · в архиве» */
  meta: string;
  essence: string;
  sections: NoteSection[];
  body: string;
  bodyTruncated: boolean;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function dayLabel(date: string | null | undefined): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec((date ?? '').trim());
  const name = m ? MONTHS[Number(m[2]) - 1] : undefined;
  return m && name ? `${Number(m[3])} ${name} ${m[1]}` : '';
}

function text(v: unknown): string {
  return typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : '';
}

/** A note id the sheet can open: `note:<id>` from a tap, a bare id, or a memory id (`ent:…@note:<id>`). */
export function noteIdOf(tapId: string): string {
  const t = tapId.trim();
  const at = t.lastIndexOf('@note:');
  if (at >= 0) return t.slice(at + 6);
  return t.startsWith('note:') ? t.slice(5) : t;
}

/** Tolerant: the PC's note is already clean, but the sheet must never crash on a half-filled one. */
export function toNoteView(raw: MemoryNote | Partial<MemoryNote>): NoteView {
  const project = text(raw.project) || (raw.scope === 'user' ? 'Обо мне' : '');
  const meta = [
    project,
    dayLabel(raw.date),
    text(raw.agent),
    raw.pinned ? 'закреплена' : '',
    raw.archived ? 'в архиве' : '',
  ].filter(Boolean);

  const sections: NoteSection[] = [];
  const entities = (Array.isArray(raw.entities) ? raw.entities : [])
    .map((e) => {
      const name = text(e?.name);
      if (!name) return '';
      const kind = text(e?.type);
      const aliases = Array.isArray(e?.aliases) ? e.aliases.map(text).filter(Boolean) : [];
      return [name, kind ? `(${kind})` : '', aliases.length ? `aka ${aliases.join(', ')}` : ''].filter(Boolean).join(' ');
    })
    .filter(Boolean);
  if (entities.length) sections.push({ title: 'Сущности', lines: entities });

  const claims = (Array.isArray(raw.claims) ? raw.claims : [])
    .map((c) => [text(c?.subject), text(c?.predicate), text(c?.object)].filter(Boolean).join(' '))
    .filter(Boolean);
  if (claims.length) sections.push({ title: 'Факты', lines: claims });

  const links = (Array.isArray(raw.links) ? raw.links : [])
    .map((l) => (text(l?.from) && text(l?.to) ? `${text(l.from)} —${text(l.rel) || '·'}→ ${text(l.to)}` : ''))
    .filter(Boolean);
  if (links.length) sections.push({ title: 'Связи', lines: links });

  return {
    title: text(raw.title) || text(raw.id) || 'Заметка',
    meta: meta.join(' · '),
    essence: text(raw.essence),
    sections,
    body: typeof raw.body === 'string' ? raw.body : '',
    bodyTruncated: raw.bodyTruncated === true,
  };
}
