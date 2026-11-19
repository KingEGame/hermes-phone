/**
 * Pure helpers behind the «Память» screen: parse the PC's answer into cards, format the note's own
 * day, and pick the label a card shows under its title. The PC's snippet already marks the match
 * with `<mark>…</mark>` (the same markup `/v1/search` uses), so spans come from the search helper
 * and there is exactly one renderer for both screens. No network, no React — unit-tested in Node.
 */
import type { MemoryHit, MemoryResponse } from '../bridge/types';
import { snippetSpans, type SnippetSpan } from '../search/results';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** A result card: what the list renders, already judged safe. */
export interface MemoryCard {
  id: string;
  title: string;
  scope: string;
  /** The matched line, still carrying `<mark>` markers — render through `spans`. */
  snippet: string;
  spans: SnippetSpan[];
  /** Project display name, or null for a fact that belongs to no single project. */
  project: string | null;
  /** `YYYY-MM-DD` as the note stores it, or null when the note has no date. */
  date: string | null;
  /** Human day for the card footer (`19 Nov 2026`), empty when unknown. */
  dateLabel: string;
  pinned: boolean;
}

/**
 * The note's own day, formatted without a timezone hop: a vault date is a calendar day
 * (`2026-11-18`), not an instant, so `new Date('2026-11-18')` (UTC midnight) must not shift it.
 */
export function memoryDateLabel(date: string | null | undefined): string {
  const m = DATE_RE.exec((date ?? '').trim());
  if (!m) return '';
  const [, year, month, day] = m;
  const monthName = MONTHS[Number(month) - 1];
  if (!monthName) return '';
  return `${Number(day)} ${monthName} ${year}`;
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function projectName(project: MemoryHit['project']): string | null {
  if (!project || typeof project !== 'object') return null;
  const name = str((project as { name?: unknown }).name).trim();
  const slug = str((project as { slug?: unknown }).slug).trim();
  return name || slug || null;
}

function normalizeHit(raw: unknown): MemoryHit | null {
  if (!raw || typeof raw !== 'object') return null;
  const item = raw as Record<string, unknown>;
  const id = str(item.id).trim();
  const snippet = str(item.snippet);
  if (!id || !snippet) return null; // nothing to cite and nothing to show
  const project = item.project && typeof item.project === 'object'
    ? (item.project as MemoryHit['project'])
    : null;
  const date = DATE_RE.test(str(item.date).trim()) ? str(item.date).trim() : null;
  return {
    id,
    scope: str(item.scope).trim() || 'user',
    project,
    date,
    title: str(item.title).trim() || id,
    snippet,
    pinned: item.pinned === true,
  };
}

/**
 * Defensive parse of `GET /v1/memory/search`: an answer that half-arrives (older PC, a proxy that
 * mangles JSON) still renders its usable cards instead of taking the screen down. `available`
 * defaults to true — only an explicit `false` means the PC has no memory at all.
 */
export function parseMemoryResponse(raw: unknown): MemoryResponse {
  const body = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const items = Array.isArray(body.items)
    ? body.items.map(normalizeHit).filter((hit): hit is MemoryHit => hit != null)
    : [];
  return { items, q: str(body.q), available: body.available !== false };
}

/** Cards for the list, in the PC's order (best match first), one per note id. */
export function toMemoryCards(page: MemoryResponse): MemoryCard[] {
  const seen = new Set<string>();
  const cards: MemoryCard[] = [];
  for (const hit of page.items) {
    if (seen.has(hit.id)) continue;
    seen.add(hit.id);
    cards.push({
      id: hit.id,
      title: hit.title,
      scope: hit.scope,
      snippet: hit.snippet,
      spans: snippetSpans(hit.snippet),
      project: projectName(hit.project),
      date: hit.date,
      dateLabel: memoryDateLabel(hit.date),
      pinned: hit.pinned,
    });
  }
  return cards;
}

/** The line under the title: project and day, pin marker first. Never empty (falls back to scope). */
export function memoryMeta(card: MemoryCard): string {
  const parts: string[] = [];
  if (card.pinned) parts.push('Pinned');
  parts.push(card.project ?? (card.scope === 'user' ? 'About you' : 'Memory'));
  if (card.dateLabel) parts.push(card.dateLabel);
  return parts.join(' · ');
}
