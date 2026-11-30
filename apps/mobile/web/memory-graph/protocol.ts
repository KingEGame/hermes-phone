/**
 * Wire protocol between the React Native screen (MemoryGraphView) and the graph page that runs inside the
 * WebView. Pure and DOM-free so `protocol.test.ts` can cover it under plain node.
 *
 *   RN -> page   {type:'graph.data', data:<GET /v1/memory/graph response>}   (or `documents` directly)
 *                {type:'graph.filter', projects: string[] | null}           (null/[] = every project)
 *                {type:'graph.highlight', ids: string[]}                    (document ids; [] clears)
 *   page -> RN   {type:'ready'} | {type:'node.tap', id} | {type:'error', message}
 *
 * The auth token never crosses this bridge: RN fetches the graph itself and only hands over the JSON.
 */

/** One document as served by /v1/memory/graph (the package's DocumentWithMemories + our extras). */
export interface GraphMemory {
  id: string;
  memory: string;
  memoryRelations?: Record<string, 'updates' | 'extends' | 'derives'> | null;
  [key: string]: unknown;
}

export interface GraphDocument {
  id: string;
  title: string | null;
  documentType: string;
  createdAt: string;
  updatedAt: string;
  summary?: string | null;
  url?: string | null;
  spaceContainerTag?: string | null;
  metadata?: { project?: string | null; [key: string]: unknown } | null;
  memories: GraphMemory[];
  [key: string]: unknown;
}

export interface GraphPayload {
  documents: GraphDocument[];
  truncated?: boolean;
  stats?: unknown;
}

export type Inbound =
  | { type: 'graph.data'; data: GraphPayload }
  | { type: 'graph.filter'; projects: string[] | null }
  | { type: 'graph.highlight'; ids: string[] };

export type Outbound =
  | { type: 'ready' }
  | { type: 'node.tap'; id: string }
  | { type: 'error'; message: string };

export interface GraphState {
  /** null until the first graph.data arrives (the page shows its loading state). */
  data: GraphPayload | null;
  projects: string[] | null;
  highlight: string[];
}

export const INITIAL_STATE: GraphState = { data: null, projects: null, highlight: [] };

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function stringList(v: unknown): string[] | null {
  if (!Array.isArray(v)) return null;
  return v.filter((x): x is string => typeof x === 'string' && x.length > 0);
}

function asPayload(v: unknown): GraphPayload | null {
  if (!isRecord(v) || !Array.isArray(v.documents)) return null;
  const documents = v.documents.filter(
    (d): d is GraphDocument => isRecord(d) && typeof d.id === 'string' && Array.isArray(d.memories),
  );
  return { ...(v as object), documents } as GraphPayload;
}

/** Accepts the raw `event.data` (JSON string or object); anything we do not understand is null. */
export function parseInbound(raw: unknown): Inbound | null {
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
    case 'graph.data': {
      const data = asPayload(msg.data ?? msg);
      return data ? { type: 'graph.data', data } : null;
    }
    case 'graph.filter': {
      const list = stringList(msg.projects ?? (typeof msg.project === 'string' ? [msg.project] : null));
      return { type: 'graph.filter', projects: list && list.length > 0 ? list : null };
    }
    case 'graph.highlight': {
      const ids = stringList(msg.ids);
      return ids ? { type: 'graph.highlight', ids } : null;
    }
    default:
      return null;
  }
}

export function reduce(state: GraphState, msg: Inbound): GraphState {
  switch (msg.type) {
    case 'graph.data':
      return { ...state, data: msg.data };
    case 'graph.filter':
      return { ...state, projects: msg.projects };
    case 'graph.highlight':
      return { ...state, highlight: msg.ids };
  }
}

/** The project a document belongs to (same rule as the RN chips). */
export function projectOf(doc: GraphDocument): string | null {
  const meta = doc.metadata?.project;
  if (typeof meta === 'string' && meta) return meta;
  return doc.spaceContainerTag || null;
}

/**
 * Documents that pass the project filter. Relations that point at a memory of a hidden document are pruned
 * so the package never has to draw an edge to a node that is not there.
 */
export function visibleDocuments(state: GraphState): GraphDocument[] {
  const all = state.data?.documents ?? [];
  const projects = state.projects;
  if (!projects || projects.length === 0) return all;
  const allowed = new Set(projects);
  const docs = all.filter((d) => {
    const p = projectOf(d);
    return p !== null && allowed.has(p);
  });
  const kept = new Set<string>();
  for (const d of docs) for (const m of d.memories) kept.add(m.id);
  return docs.map((d) => {
    let touched = false;
    const memories = d.memories.map((m) => {
      const rel = m.memoryRelations;
      if (!rel) return m;
      const ids = Object.keys(rel);
      if (ids.every((id) => kept.has(id))) return m;
      touched = true;
      const pruned: Record<string, 'updates' | 'extends' | 'derives'> = {};
      for (const id of ids) if (kept.has(id)) pruned[id] = rel[id]!;
      return { ...m, memoryRelations: pruned };
    });
    return touched ? { ...d, memories } : d;
  });
}

/** Highlight ids that exist in the visible set (the package ignores unknown ones, but this keeps it tidy). */
export function visibleHighlight(state: GraphState, docs: GraphDocument[]): string[] {
  if (state.highlight.length === 0) return [];
  const ids = new Set(docs.map((d) => d.id));
  return state.highlight.filter((id) => ids.has(id));
}

export function serialize(msg: Outbound): string {
  return JSON.stringify(msg);
}

/** Russian plural form: plural(1,'факт','факта','фактов') = 'факт', 3 -> 'факта', 5/11/12 -> 'фактов'. */
export function plural(n: number, one: string, few: string, many: string): string {
  const a = Math.abs(n) % 100;
  const b = a % 10;
  if (a > 10 && a < 20) return many;
  if (b === 1) return one;
  if (b >= 2 && b <= 4) return few;
  return many;
}
