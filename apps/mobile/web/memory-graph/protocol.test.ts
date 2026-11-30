import test from 'node:test';
import assert from 'node:assert/strict';
import {
  INITIAL_STATE,
  parseInbound,
  plural,
  reduce,
  serialize,
  visibleDocuments,
  visibleHighlight,
  type GraphDocument,
  type GraphState,
} from './protocol';

function doc(id: string, project: string, memories: Array<[string, Record<string, 'updates' | 'extends'>?]>): GraphDocument {
  return {
    id,
    title: id,
    documentType: 'hermes',
    createdAt: '2026-11-01T00:00:00Z',
    updatedAt: '2026-11-01T00:00:00Z',
    spaceContainerTag: project,
    metadata: { project },
    memories: memories.map(([mid, rel]) => ({ id: mid, memory: mid, ...(rel ? { memoryRelations: rel } : {}) })),
  };
}

const A = doc('note:a', 'alpha', [['m1'], ['m2', { m3: 'extends' }]]);
const B = doc('note:b', 'beta', [['m3'], ['m4', { m1: 'updates', m3: 'extends' }]]);
const C = doc('note:c', 'gamma', [['m5']]);

function loaded(extra: Partial<GraphState> = {}): GraphState {
  return { ...reduce(INITIAL_STATE, { type: 'graph.data', data: { documents: [A, B, C] } }), ...extra };
}

test('parseInbound: graph.data from a JSON string, wrapped or flat', () => {
  const wrapped = parseInbound(JSON.stringify({ type: 'graph.data', data: { documents: [A], truncated: true } }));
  assert.equal(wrapped?.type, 'graph.data');
  assert.ok(wrapped?.type === 'graph.data' && wrapped.data.documents.length === 1 && wrapped.data.truncated === true);
  const flat = parseInbound({ type: 'graph.data', documents: [A, B] });
  assert.ok(flat?.type === 'graph.data' && flat.data.documents.length === 2);
});

test('parseInbound: documents without id/memories are dropped, junk is null', () => {
  const m = parseInbound({ type: 'graph.data', data: { documents: [A, { id: 'x' }, null, { memories: [] }] } });
  assert.ok(m?.type === 'graph.data' && m.data.documents.length === 1);
  assert.equal(parseInbound('not json'), null);
  assert.equal(parseInbound(null), null);
  assert.equal(parseInbound({ nope: 1 }), null);
  assert.equal(parseInbound({ type: 'graph.unknown' }), null);
  assert.equal(parseInbound({ type: 'graph.data', data: { documents: 'x' } }), null);
});

test('parseInbound: filter accepts list, single project, null and empty (= all)', () => {
  assert.deepEqual(parseInbound({ type: 'graph.filter', projects: ['alpha', 'beta'] }), { type: 'graph.filter', projects: ['alpha', 'beta'] });
  assert.deepEqual(parseInbound({ type: 'graph.filter', project: 'alpha' }), { type: 'graph.filter', projects: ['alpha'] });
  assert.deepEqual(parseInbound({ type: 'graph.filter', projects: null }), { type: 'graph.filter', projects: null });
  assert.deepEqual(parseInbound({ type: 'graph.filter', projects: [] }), { type: 'graph.filter', projects: null });
  assert.deepEqual(parseInbound({ type: 'graph.filter', projects: ['a', 3, ''] }), { type: 'graph.filter', projects: ['a'] });
});

test('parseInbound: highlight needs an id list', () => {
  assert.deepEqual(parseInbound({ type: 'graph.highlight', ids: ['note:a', 7] }), { type: 'graph.highlight', ids: ['note:a'] });
  assert.deepEqual(parseInbound({ type: 'graph.highlight', ids: [] }), { type: 'graph.highlight', ids: [] });
  assert.equal(parseInbound({ type: 'graph.highlight' }), null);
});

test('reduce keeps data, filter and highlight independent', () => {
  let s = reduce(INITIAL_STATE, { type: 'graph.filter', projects: ['alpha'] });
  assert.equal(s.data, null);
  s = reduce(s, { type: 'graph.data', data: { documents: [A, B] } });
  s = reduce(s, { type: 'graph.highlight', ids: ['note:a'] });
  assert.deepEqual(s.projects, ['alpha']);
  assert.deepEqual(s.highlight, ['note:a']);
  assert.equal(s.data?.documents.length, 2);
});

test('visibleDocuments: no filter shows everything, nothing before data', () => {
  assert.equal(visibleDocuments(INITIAL_STATE).length, 0);
  assert.equal(visibleDocuments(loaded()).length, 3);
  assert.equal(visibleDocuments(loaded({ projects: [] })).length, 3);
});

test('visibleDocuments: project filter keeps matching documents (metadata.project or spaceContainerTag)', () => {
  const docs = visibleDocuments(loaded({ projects: ['alpha', 'gamma'] }));
  assert.deepEqual(docs.map((d) => d.id), ['note:a', 'note:c']);
  const tagOnly: GraphDocument = { ...A, id: 'note:t', metadata: null, spaceContainerTag: 'delta' };
  const s = reduce(INITIAL_STATE, { type: 'graph.data', data: { documents: [tagOnly] } });
  assert.equal(visibleDocuments({ ...s, projects: ['delta'] }).length, 1);
  assert.equal(visibleDocuments({ ...s, projects: ['alpha'] }).length, 0);
});

test('visibleDocuments: relations to hidden documents are pruned, the input is not mutated', () => {
  const docs = visibleDocuments(loaded({ projects: ['beta'] }));
  const m4 = docs[0]!.memories.find((m) => m.id === 'm4')!;
  assert.deepEqual(m4.memoryRelations, { m3: 'extends' }); // m1 (updates) lives in hidden note:a
  assert.deepEqual(B.memories[1]!.memoryRelations, { m1: 'updates', m3: 'extends' });
  // untouched memories are the same objects (no needless cloning of a 14k-memory graph)
  assert.equal(docs[0]!.memories[0], B.memories[0]);
});

test('visibleDocuments: relations survive when every endpoint is visible', () => {
  const docs = visibleDocuments(loaded({ projects: ['alpha', 'beta'] }));
  assert.equal(docs[1], B);
});

test('visibleHighlight drops ids that are not on screen', () => {
  const s = loaded({ projects: ['alpha'], highlight: ['note:a', 'note:b', 'note:zzz'] });
  assert.deepEqual(visibleHighlight(s, visibleDocuments(s)), ['note:a']);
  assert.deepEqual(visibleHighlight(loaded(), []), []);
});

test('serialize: outbound frames are plain JSON the RN side can parse', () => {
  assert.equal(serialize({ type: 'ready' }), '{"type":"ready"}');
  assert.deepEqual(JSON.parse(serialize({ type: 'node.tap', id: 'note:a' })), { type: 'node.tap', id: 'note:a' });
});

test('plural: Russian forms', () => {
  const f = (n: number) => plural(n, 'факт', 'факта', 'фактов');
  assert.deepEqual([0, 1, 2, 4, 5, 11, 12, 14, 21, 22, 25, 101, 111].map(f), [
    'фактов', 'факт', 'факта', 'факта', 'фактов', 'фактов', 'фактов', 'фактов', 'факт', 'факта', 'фактов', 'факт', 'фактов',
  ]);
});
