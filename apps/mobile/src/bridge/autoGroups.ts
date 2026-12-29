/** Automatic sessions (cron, kanban workers, subagents…) — hidden from the main chat list, shown as cards. */
import type { Session } from './types';

export const AUTO_SOURCES = new Set(['cron', 'kanban', 'subagent', 'tool', 'oneshot']);

export const isAuto = (s: Session): boolean => AUTO_SOURCES.has(s.source);

export interface AutoGroup {
  key: string;
  source: string;
  label: string;
  count: number;
  latest: string | null;
  working: number;
}

/** "[LocalModel] skeptic Published X" → "[LocalModel] skeptic"; "LocalModel research: check…" → "LocalModel research". */
export function groupLabel(title: string): string {
  const head = (title || '').split(/\s[·—–-]\s|:/)[0].trim();
  const words = head.split(/\s+/).filter(Boolean).slice(0, 3).join(' ');
  return words || 'Untitled';
}

export function groupKey(s: Session): string {
  return `${s.source}|${groupLabel(s.title).toLowerCase()}`;
}

export function buildAutoGroups(sessions: Session[]): AutoGroup[] {
  const map = new Map<string, AutoGroup>();
  for (const s of sessions) {
    if (!isAuto(s)) continue;
    const key = groupKey(s);
    const t = s.updatedAt ?? s.startedAt;
    const g = map.get(key) ?? { key, source: s.source, label: groupLabel(s.title), count: 0, latest: null, working: 0 };
    g.count += 1;
    if (s.status === 'working') g.working += 1;
    if (t && (!g.latest || Date.parse(t) > Date.parse(g.latest))) g.latest = t;
    map.set(key, g);
  }
  return [...map.values()].sort((a, b) => Date.parse(b.latest ?? '') - Date.parse(a.latest ?? '') || 0);
}
