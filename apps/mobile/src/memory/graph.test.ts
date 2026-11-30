import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BridgeClient } from '../bridge/client';
import type { MemoryGraphDocument } from '../bridge/types';
import {
  allowNavigation,
  dataMessage,
  documentProject,
  filterMessage,
  graphRequest,
  graphSummary,
  highlightIds,
  highlightMessage,
  noteIdOf,
  parseGraphEvent,
  parseGraphResponse,
  plural,
  projectChips,
  toggleProject,
  toNoteView,
  truncatedNotice,
  visibleHighlightCount,
  GRAPH_ORIGIN_WHITELIST,
} from './graph';
import { parseInbound, visibleDocuments, INITIAL_STATE, type GraphState } from '../../web/memory-graph/protocol';

const doc = (id: string, project: string | null, over: Partial<MemoryGraphDocument> = {}): MemoryGraphDocument => ({
  id: `note:${id}`,
  title: id,
  documentType: 'hermes',
  createdAt: '2026-11-18T00:00:00Z',
  updatedAt: '2026-11-18T00:00:00Z',
  spaceContainerTag: project ?? 'unsorted',
  metadata: project ? { project } : null,
  memories: [{ id: `ent:x@note:${id}`, memory: 'x' }],
  ...over,
});

describe('parseGraphResponse', () => {
  it('keeps documents with an id and a memories array, drops the rest', () => {
    const r = parseGraphResponse({
      available: true,
      documents: [doc('a', 'p'), { id: '', memories: [] }, { id: 'note:b' }, null, 'x'],
      stats: { documents: 1, memories: 1, edges: { derives: 1, updates: 0, extends: 2 } },
      truncated: false,
    });
    assert.deepEqual(r.documents.map((d) => d.id), ['note:a']);
    assert.equal(r.stats.edges.extends, 2);
    assert.equal(r.truncated, false);
    assert.equal(r.available, true);
  });

  it('only an explicit available:false means "no vault"; garbage is an empty graph', () => {
    assert.equal(parseGraphResponse({ available: false, documents: [] }).available, false);
    assert.equal(parseGraphResponse({ documents: [] }).available, true);
    for (const junk of [null, undefined, 7, 'x', [], { documents: 'no' }]) {
      const r = parseGraphResponse(junk);
      assert.deepEqual(r.documents, []);
      assert.equal(r.truncated, false);
    }
  });

  it('recomputes stats the PC left out and reads truncated only when true', () => {
    const r = parseGraphResponse({ documents: [doc('a', 'p'), doc('b', 'p')], truncated: true });
    assert.equal(r.stats.documents, 2);
    assert.equal(r.stats.memories, 2);
    assert.equal(r.truncated, true);
    assert.equal(parseGraphResponse({ documents: [], truncated: 'yes' }).truncated, false);
  });
});

describe('request and summary', () => {
  it('asks without the archive unless «показать забытое» is on', () => {
    assert.deepEqual(graphRequest(false), { archived: 0 });
    assert.deepEqual(graphRequest(true), { archived: 1 });
  });

  it('summarises in Russian with the right plural', () => {
    const g = parseGraphResponse({ documents: [doc('a', 'p')] });
    assert.equal(graphSummary(g), '1 заметка · 1 факт');
    assert.equal(plural(2, 'заметка', 'заметки', 'заметок'), 'заметки');
    assert.equal(plural(11, 'заметка', 'заметки', 'заметок'), 'заметок');
    assert.equal(plural(21, 'заметка', 'заметки', 'заметок'), 'заметка');
    const many = parseGraphResponse({ documents: Array.from({ length: 2070 }, (_, i) => doc(`n${i}`, 'p')) });
    assert.match(graphSummary(many), /^2\u00a0070 заметок · 2\u00a0070 фактов$/);
  });

  it('warns only when the PC cut the answer', () => {
    assert.match(truncatedNotice({ truncated: true }) ?? '', /не все заметки/);
    assert.equal(truncatedNotice({ truncated: false }), null);
  });
});

describe('project chips', () => {
  const docs = [doc('a', 'alpha'), doc('b', 'beta'), doc('c', 'alpha'), doc('d', null), { ...doc('e', null), spaceContainerTag: 'user' }];

  it('counts documents per project, biggest first, ties alphabetical', () => {
    const chips = projectChips(docs);
    assert.deepEqual(chips.map((c) => [c.key, c.count]), [['alpha', 2], ['beta', 1], ['unsorted', 1], ['user', 1]]);
    assert.equal(chips.find((c) => c.key === 'user')!.label, 'Обо мне');
    assert.equal(chips.find((c) => c.key === 'unsorted')!.label, 'Без проекта');
    assert.equal(chips.find((c) => c.key === 'alpha')!.label, 'alpha');
  });

  it('a chip key is exactly what the page filters on (same rule as web/memory-graph/protocol.ts)', () => {
    const payload = { documents: docs, truncated: false };
    const data = parseInbound({ type: 'graph.data', data: payload });
    if (!data || data.type !== 'graph.data') throw new Error('page parser rejected graph.data');
    for (const chip of projectChips(docs)) {
      const state: GraphState = { ...INITIAL_STATE, data: data.data, projects: [chip.key] };
      assert.equal(visibleDocuments(state).length, chip.count, `chip ${chip.key}`);
    }
    for (const d of docs) assert.ok(documentProject(d));
  });

  it('toggles a project in and out of the selection', () => {
    assert.deepEqual(toggleProject([], 'a'), ['a']);
    assert.deepEqual(toggleProject(['a'], 'b'), ['a', 'b']);
    assert.deepEqual(toggleProject(['a', 'b'], 'a'), ['b']);
  });

  it('the filter message round-trips through the page parser; an empty selection is "all"', () => {
    const some = parseInbound(filterMessage(['alpha', 'beta']));
    assert.deepEqual(some, { type: 'graph.filter', projects: ['alpha', 'beta'] });
    assert.equal(JSON.parse(filterMessage([])).projects, null);
    assert.deepEqual(parseInbound(filterMessage([])), { type: 'graph.filter', projects: null });
  });
});

describe('search highlight', () => {
  it('maps note ids to document ids, once each, ignoring blanks', () => {
    assert.deepEqual(highlightIds(['hermes-1', ' user-2 ', 'note:hermes-1', '', 'hermes-1']), ['note:hermes-1', 'note:user-2']);
    assert.deepEqual(highlightIds([]), []);
  });

  it('counts only highlighted notes that are on the graph', () => {
    const docs = [doc('a', 'p'), doc('b', 'p')];
    assert.equal(visibleHighlightCount(['note:a', 'note:zzz'], docs), 1);
    assert.equal(visibleHighlightCount([], docs), 0);
  });

  it('the highlight message round-trips through the page parser', () => {
    assert.deepEqual(parseInbound(highlightMessage(['note:a'])), { type: 'graph.highlight', ids: ['note:a'] });
    assert.deepEqual(parseInbound(highlightMessage([])), { type: 'graph.highlight', ids: [] });
  });
});

describe('the data message', () => {
  it('is what the page expects, and never carries a token', () => {
    const g = parseGraphResponse({ documents: [doc('a', 'p')] });
    const msg = dataMessage(g);
    const parsed = parseInbound(msg);
    if (!parsed || parsed.type !== 'graph.data') throw new Error('page parser rejected graph.data');
    assert.equal(parsed.data.documents.length, 1);
    assert.doesNotMatch(msg, /token|authorization|bearer/i);
  });
});

describe('page → RN events', () => {
  it('parses ready, node.tap and error from the JSON string the page posts', () => {
    assert.deepEqual(parseGraphEvent('{"type":"ready"}'), { type: 'ready' });
    assert.deepEqual(parseGraphEvent('{"type":"node.tap","id":"note:hermes-1"}'), { type: 'node.tap', id: 'note:hermes-1' });
    assert.deepEqual(parseGraphEvent({ type: 'error', message: 'boom' }), { type: 'error', message: 'boom' });
    assert.equal(parseGraphEvent('{"type":"error"}')?.type, 'error');
  });

  it('refuses anything else', () => {
    for (const junk of [null, undefined, 'not json', '[]', '{"type":"nope"}', '{"type":"node.tap"}', '{"type":"node.tap","id":"  "}', 5]) {
      assert.equal(parseGraphEvent(junk), null, String(junk));
    }
  });
});

describe('WebView confinement', () => {
  it('lets nothing navigate away from the page', () => {
    assert.equal(allowNavigation('about:blank'), true);
    assert.equal(allowNavigation(''), true);
    assert.equal(allowNavigation(undefined), true);
    for (const url of ['https://example.com/', 'http://127.0.0.1:8097/v1/health', 'file:///data/data/x', 'javascript:alert(1)', 'intent://x']) {
      assert.equal(allowNavigation(url), false, url);
    }
    assert.deepEqual(GRAPH_ORIGIN_WHITELIST, ['about:blank']);
  });
});

describe('note sheet', () => {
  it('accepts a tap id in any of the three forms the PC understands', () => {
    assert.equal(noteIdOf('note:hermes-abc'), 'hermes-abc');
    assert.equal(noteIdOf('hermes-abc'), 'hermes-abc');
    assert.equal(noteIdOf('ent:lighthouse@note:hermes-abc'), 'hermes-abc');
  });

  it('shapes a full note', () => {
    const v = toNoteView({
      id: 'hermes-1',
      title: 'Fix the lighthouse',
      project: 'beacon',
      scope: 'project',
      date: '2026-11-18',
      agent: 'hermes',
      essence: 'We fixed it.',
      pinned: true,
      archived: true,
      body: 'Body text',
      bodyTruncated: true,
      claims: [{ subject: 'lighthouse', predicate: 'is', object: 'fixed', kind: 'decision' }],
      entities: [{ name: 'Lighthouse', type: 'place', project: 'beacon', aliases: ['Beacon', 'Tower'] }],
      links: [{ from: 'Lighthouse', rel: 'part_of', to: 'Harbour' }],
    });
    assert.equal(v.title, 'Fix the lighthouse');
    assert.equal(v.meta, 'beacon · 18 Nov 2026 · hermes · закреплена · в архиве');
    assert.equal(v.essence, 'We fixed it.');
    assert.deepEqual(v.sections.map((s) => s.title), ['Сущности', 'Факты', 'Связи']);
    assert.deepEqual(v.sections[0]!.lines, ['Lighthouse (place) aka Beacon, Tower']);
    assert.deepEqual(v.sections[1]!.lines, ['lighthouse is fixed']);
    assert.deepEqual(v.sections[2]!.lines, ['Lighthouse —part_of→ Harbour']);
    assert.equal(v.bodyTruncated, true);
  });

  it('survives a half-filled note without throwing or empty sections', () => {
    const v = toNoteView({ id: 'user-9', scope: 'user', entities: [{ name: '', type: '', project: '', aliases: [] }], claims: [{}] });
    assert.equal(v.title, 'user-9');
    assert.equal(v.meta, 'Обо мне');
    assert.deepEqual(v.sections, []);
    assert.equal(v.body, '');
    assert.equal(toNoteView({}).title, 'Заметка');
  });
});

describe('client: memoryGraph / memoryNote', () => {
  const recorder = (reply: unknown, status = 200) => {
    const calls: Array<{ url: string; auth: string | null }> = [];
    const fetchImpl = (async (url: string, init: { headers: Record<string, string> }) => {
      calls.push({ url, auth: init.headers.Authorization ?? null });
      return new Response(JSON.stringify(reply), { status, headers: { 'Content-Type': 'application/json' } });
    }) as unknown as typeof fetch;
    return { calls, client: new BridgeClient({ baseUrl: 'https://pc.test:8097', token: 'tok', fetchImpl }) };
  };

  it('asks /v1/memory/graph?archived=0 by default and sends the token as a header only', async () => {
    const { calls, client } = recorder({ available: true, documents: [], stats: {}, truncated: false });
    await client.memoryGraph(graphRequest(false));
    assert.equal(calls[0]!.url, 'https://pc.test:8097/v1/memory/graph?archived=0');
    assert.equal(calls[0]!.auth, 'Bearer tok');
    await client.memoryGraph(graphRequest(true));
    assert.equal(calls[1]!.url, 'https://pc.test:8097/v1/memory/graph?archived=1');
    await client.memoryGraph();
    assert.equal(calls[2]!.url, 'https://pc.test:8097/v1/memory/graph');
  });

  it('passes project / minShared / limitDocs through', async () => {
    const { calls, client } = recorder({ documents: [] });
    await client.memoryGraph({ archived: 0, project: 'alpha', minShared: 1, limitDocs: 500 });
    assert.equal(calls[0]!.url, 'https://pc.test:8097/v1/memory/graph?archived=0&project=alpha&minShared=1&limitDocs=500');
  });

  it('asks one note by an encoded id and surfaces a 404', async () => {
    const ok = recorder({ id: 'hermes-1', title: 't' });
    await ok.client.memoryNote('hermes-1');
    assert.equal(ok.calls[0]!.url, 'https://pc.test:8097/v1/memory/note?id=hermes-1');
    await ok.client.memoryNote('ent:a b@note:x');
    assert.equal(ok.calls[1]!.url, 'https://pc.test:8097/v1/memory/note?id=ent%3Aa%20b%40note%3Ax');

    const missing = recorder({ error: { code: 'MEMORY_NOTE_NOT_FOUND', message: 'no such note' } }, 404);
    await assert.rejects(missing.client.memoryNote('nope'), (e: { code?: string; status?: number }) => e.code === 'MEMORY_NOTE_NOT_FOUND' && e.status === 404);
  });
});

describe('MemoryGraphView source guard', () => {
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'components', 'MemoryGraphView.tsx'), 'utf8');

  it('confines the WebView: string source, about:blank origin, no navigation, no file access', () => {
    assert.match(src, /source=\{SOURCE\}/);
    assert.match(src, /originWhitelist=\{GRAPH_ORIGIN_WHITELIST\}/);
    assert.match(src, /onShouldStartLoadWithRequest=\{\(req\) => allowNavigation\(req\.url\)\}/);
    for (const prop of ['allowFileAccess={false}', 'allowFileAccessFromFileURLs={false}', 'allowUniversalAccessFromFileURLs={false}', 'domStorageEnabled={false}']) {
      assert.ok(src.includes(prop), prop);
    }
    assert.doesNotMatch(src, /source=\{\{\s*uri/);
  });

  it('leaves every gesture to the graph: no WebView zoom, no scroll chaining, no page scale', () => {
    for (const prop of [
      'scalesPageToFit={false}',
      'setBuiltInZoomControls={false}',
      'setDisplayZoomControls={false}',
      'scrollEnabled={false}',
      'nestedScrollEnabled={false}',
      'textZoom={100}',
    ]) {
      assert.ok(src.includes(prop), prop);
    }
    assert.doesNotMatch(src, /<ScrollView[^>]*>\s*<WebView/);
  });

  it('never hands the bridge token to the page: no headers, no token, no auth in the WebView props', () => {
    assert.doesNotMatch(src, /injectedJavaScript/);
    assert.doesNotMatch(src, /headers\s*[:=]/);
    assert.doesNotMatch(src, /\.token\b|\btoken\s*[:=]|authorization|bearer/i);
  });
});
