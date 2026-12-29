/**
 * Pure helpers behind the search screen. The PC's FTS `snippet()` already marks the match with
 * `<mark>…</mark>`; this module turns that markup into renderable spans and folds the flat hit list
 * into per-session groups. No network, no React — unit-tested in Node.
 */
import type { ProjectRef, SearchHit } from '../bridge/types';

export interface SnippetSpan {
  text: string;
  /** True for the part the query matched — the screen emphasizes it. */
  match: boolean;
}

const MARK_START = '<mark>';
const MARK_END = '</mark>';

/**
 * Split a marked-up snippet into `{text, match}` spans. An unbalanced marker is kept as plain text
 * (no character is ever dropped), so a truncated snippet still renders exactly what the PC sent.
 */
export function snippetSpans(snippet: string | null | undefined): SnippetSpan[] {
  const spans: SnippetSpan[] = [];
  let rest = snippet ?? '';
  let matched = false;
  while (rest) {
    const marker = matched ? MARK_END : MARK_START;
    const at = rest.indexOf(marker);
    const head = at < 0 ? rest : rest.slice(0, at);
    if (head) spans.push({ text: head, match: matched });
    if (at < 0) break;
    rest = rest.slice(at + marker.length);
    matched = !matched;
  }
  return spans;
}

/** The same snippet without markers — for accessibility labels and list keys. */
export function plainSnippet(snippet: string | null | undefined): string {
  return snippetSpans(snippet)
    .map((s) => s.text)
    .join('');
}

export interface SearchGroup {
  sessionId: string;
  title: string;
  source: string;
  project: ProjectRef | null;
  /** The session's hits, in the PC's order (word-index hits first, then trigram-only ones). */
  hits: SearchHit[];
  /** Newest hit in the group — what the section header shows. */
  updatedAt: string | null;
}

/**
 * Group hits by session, keeping the PC's relevance order: the group with the best hit comes first
 * and hits inside a group stay in the order the server returned them.
 */
export function groupSearchHits(items: readonly SearchHit[]): SearchGroup[] {
  const groups: SearchGroup[] = [];
  const bySession = new Map<string, SearchGroup>();
  for (const hit of items) {
    let group = bySession.get(hit.sessionId);
    if (!group) {
      group = {
        sessionId: hit.sessionId,
        title: hit.title || hit.sessionId,
        source: hit.source,
        project: hit.project ?? null,
        hits: [],
        updatedAt: null,
      };
      bySession.set(hit.sessionId, group);
      groups.push(group);
    }
    group.hits.push(hit);
    group.updatedAt = newer(group.updatedAt, hit.createdAt);
  }
  return groups;
}

function newer(a: string | null, b: string | null | undefined): string | null {
  if (!b) return a;
  if (!a) return b;
  const ta = Date.parse(a);
  const tb = Date.parse(b);
  if (Number.isNaN(tb)) return a;
  if (Number.isNaN(ta)) return b;
  return tb > ta ? b : a;
}
