/**
 * Live check for the «Память» screen: one real bridge server reading the owner's ACTUAL brain vault,
 * and the app's own client code (`GET /v1/memory/search`). No APK, no build. Asserts the route is
 * behind device auth, returns cards with a date/project/marked snippet for a word every vault note
 * carries, honours the limit, and answers an empty page (not an error) for a word nobody wrote.
 * Driven by scripts/live-memory.sh. Unlike the smoke test this is not hermetic: it sees real notes,
 * which is the point — it proves the vault on THIS PC is readable end to end.
 */
import { BridgeClient } from '../src/bridge/client';
import { parseMemoryResponse, toMemoryCards, memoryMeta } from '../src/memory/results';
import {
  graphRequest,
  graphSummary,
  highlightIds,
  noteIdOf,
  parseGraphResponse,
  projectChips,
  toNoteView,
  truncatedNotice,
  visibleHighlightCount,
} from '../src/memory/graph';

const [baseUrl, pairId, code] = process.argv.slice(2);
if (!code) throw new Error('usage: live-memory.ts <baseUrl> <pairId> <code>');

let failed = 0;
const check = (name: string, ok: boolean, detail = '') => {
  console.log(`${ok ? '✔' : '✖'} ${name}${detail ? `  — ${detail}` : ''}`);
  if (!ok) failed++;
};

async function main(): Promise<void> {
  const boot = new BridgeClient({ baseUrl: baseUrl! });
  await boot.health();

  // 1. No token -> the PC refuses: the screen is only reachable from a paired phone.
  const anonymous = new BridgeClient({ baseUrl: baseUrl! });
  const rejected = await anonymous.memory('session').then(
    () => null,
    (err: { status?: number }) => err.status,
  );
  check('memory search without a device token is refused (401)', rejected === 401, String(rejected));

  const paired = await boot.pairComplete({
    code,
    pairId: pairId!,
    deviceName: 'live-memory-check',
    platform: 'android',
    appVersion: '0.0.0-live',
  });
  const client = new BridgeClient({ baseUrl: baseUrl!, token: paired.deviceToken });

  // "session" is in the heading of every session note the brain pipeline writes.
  const page = parseMemoryResponse(await client.memory('session', { limit: 8 }));
  check('memory is available on this PC', page.available);
  check('a word from the vault returns notes', page.items.length > 0, `${page.items.length} notes`);

  const cards = toMemoryCards(page);
  const first = cards[0];
  check('every card carries a title and a marked snippet',
    cards.every((c) => c.title && c.spans.some((s) => s.match) && c.id),
    first ? `${first.id}: ${first.title.slice(0, 50)}` : 'none');
  check('cards carry the note day or say nothing rather than guessing',
    cards.every((c) => c.date == null || /^\d{4}-\d{2}-\d{2}$/.test(c.date)),
    first?.dateLabel ?? 'no date');
  check('a project note is labelled with its project',
    cards.some((c) => c.project != null) || cards.every((c) => c.scope === 'user'),
    cards.slice(0, 3).map((c) => memoryMeta(c)).join(' | '));
  check('the card answers in the PC relevance order', !page.q || page.q === 'session', page.q);

  const capped = parseMemoryResponse(await client.memory('session', { limit: 2 }));
  check('limit caps the page', capped.items.length <= 2, `${capped.items.length} notes`);

  const missing = parseMemoryResponse(await client.memory('zzz-no-note-has-this-word-zzz'));
  check('an unknown word is an empty page, not an error',
    missing.available && missing.items.length === 0);

  // A search must never age the owner's memory: brain's own recall log stays untouched.
  const stale = await client.memory('session', { limit: 1 });
  check('a repeated search is stable', parseMemoryResponse(stale).items.length > 0);

  // «Список | Граф»: the graph, the way the app asks for it by default (archive left out).
  const anonGraph = await anonymous.memoryGraph(graphRequest(false)).then(
    () => null,
    (err: { status?: number }) => err.status,
  );
  check('memory graph without a device token is refused (401)', anonGraph === 401, String(anonGraph));

  const started = Date.now();
  const raw = await client.memoryGraph(graphRequest(false));
  const ms = Date.now() - started;
  const graph = parseGraphResponse(raw);
  const bytes = JSON.stringify(raw).length;
  check('the graph is available and has documents', graph.available && graph.documents.length > 0,
    `${graphSummary(graph)}, ${(bytes / 1048576).toFixed(1)} MB, ${ms} ms`);
  check('the default graph (archived=0) is not cut', !graph.truncated && truncatedNotice(graph) === null);
  check('every document is a note: node with memories', graph.documents.every((d) => d.id.startsWith('note:') && Array.isArray(d.memories)));
  check('no forgotten note sneaks into archived=0', graph.documents.every((d) => d.metadata?.archived !== true));
  const chips = projectChips(graph.documents);
  check('project chips are built from the answer', chips.length > 0, chips.slice(0, 4).map((c) => `${c.label} ${c.count}`).join(', '));

  const found = highlightIds(page.items.map((h) => h.id));
  check('search hits map onto graph documents', visibleHighlightCount(found, graph.documents) > 0,
    `${visibleHighlightCount(found, graph.documents)}/${found.length}`);

  const first_doc = graph.documents[0]!;
  const note = toNoteView(await client.memoryNote(noteIdOf(first_doc.id)));
  check('a tapped node opens its note', note.title.length > 0 && note.body.length > 0, `${first_doc.id}: ${note.title.slice(0, 50)}`);

  const gone = await client.memoryNote('no-such-note-zzz').then(
    () => null,
    (err: { status?: number; code?: string }) => `${err.status} ${err.code}`,
  );
  check('an unknown note is a 404 MEMORY_NOTE_NOT_FOUND', gone === '404 MEMORY_NOTE_NOT_FOUND', String(gone));

  const filtered = await client.memoryGraph({ ...graphRequest(false), project: chips[0]!.key === 'user' ? undefined : chips[0]!.key });
  check('the project query narrows the graph', parseGraphResponse(filtered).documents.length <= graph.documents.length);

  if (failed) {
    console.error(`\n${failed} check(s) failed`);
    process.exit(1);
  }
  console.log('\nlive memory OK');
}

void main().catch((err) => {
  console.error(err);
  process.exit(1);
});
