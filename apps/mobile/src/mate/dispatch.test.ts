import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { cardFor, classifyError, deliverWith, dispatchRoute, flushSay, pcMessage, queuedSay } from './dispatch';
import { MateOutbox, OUTBOX_LIMITS, backoffMs, memoryStore, parseItems, type OutboxItem } from './outbox';
import { FakePc } from './testkit';
import type { Route } from './types';

const HOUR = 3600_000;

function rig(start = 1_000_000) {
  let t = start;
  let n = 0;
  const store = memoryStore();
  const outbox = new MateOutbox(store, () => t);
  const pc = new FakePc();
  const deps = { port: pc, outbox, newId: () => `id${++n}`, now: () => t };
  return { store, outbox, pc, deps, tick: (ms: number) => void (t += ms) };
}

const task = (text: string, extra: Partial<Route> = {}): Route => ({ route: 'pc_task', say: 'Передаю.', task: text, ...extra });

describe('dispatch: a reply never touches the PC or the queue', () => {
  it('speaks the say and does nothing else', async () => {
    const r = rig();
    const d = await dispatchRoute({ route: 'reply', say: 'Привет.' }, r.deps);
    assert.deepEqual(d, { spoken: 'Привет.', outcome: 'none' });
    assert.equal(r.pc.texts.length + r.pc.cards.length, 0);
    assert.equal(await r.outbox.size(), 0);
    assert.equal(r.store.raw, null);
  });
});

describe('dispatch: with the PC online', () => {
  it('pc_task goes into the PC chat as TEXT, and the queue is empty afterwards', async () => {
    const r = rig();
    const d = await dispatchRoute(task('собери новую версию'), r.deps);
    assert.equal(d.outcome, 'sent');
    assert.equal(d.spoken, 'Передаю.');
    assert.equal(r.pc.texts.length, 1);
    assert.match(r.pc.texts[0].text, /^Задача от Mate с телефона/);
    assert.ok(r.pc.texts[0].text.endsWith('собери новую версию'));
    assert.equal(r.pc.texts[0].id, 'id1');
    assert.equal(await r.outbox.size(), 0);
  });

  it('a board task becomes a triage card, not a chat message', async () => {
    const r = rig();
    await dispatchRoute(task('разобрать почту за месяц и свести в таблицу, долго', { board: true }), r.deps);
    assert.equal(r.pc.texts.length, 0);
    assert.equal(r.pc.cards.length, 1);
    assert.ok(r.pc.cards[0].title.length <= 71);
    assert.match(r.pc.cards[0].body, /через Mate на телефоне/);
  });

  it('pc_tool and remember say what they are, in words the PC agent can act on', async () => {
    const r = rig();
    await dispatchRoute({ route: 'pc_tool', say: 'Запускаю.', tool: 'git_status', task: 'репозиторий phone' }, r.deps);
    await dispatchRoute({ route: 'remember', say: 'Запомню.', task: 'по средам созвон' }, r.deps);
    assert.equal(r.pc.texts[0].text, 'Mate с телефона просит запустить инструмент git_status: репозиторий phone');
    assert.match(r.pc.texts[1].text, /просит запомнить \(brain, заметка о владельце\): по средам созвон$/);
  });

  it('only text reaches the PC: no audio, no raw conversation', async () => {
    const r = rig();
    await dispatchRoute(task('проверь диск'), r.deps);
    for (const m of r.pc.texts) assert.equal(typeof m.text, 'string');
    assert.deepEqual(Object.keys(r.pc.texts[0]).sort(), ['id', 'text']);
  });
});

describe('dispatch: without a link nothing is lost', () => {
  it('queues, speaks an honest "when the link is back", sends nothing', async () => {
    const r = rig();
    r.pc.up = false;
    const d = await dispatchRoute(task('собери новую версию'), r.deps);
    assert.equal(d.outcome, 'queued');
    assert.match(d.spoken, /^Связи с ПК нет\. Передам, как только она появится: собери новую версию/);
    assert.equal(r.pc.texts.length, 0);
    assert.equal((await r.outbox.list()).length, 1);
  });

  it('the item is on disk BEFORE any send (a kill mid-send repeats it, idempotently)', async () => {
    const r = rig();
    let rawAtSend = '';
    r.pc.sendText = async (text, id) => {
      rawAtSend = r.store.raw ?? '';
      r.pc.texts.push({ text, id });
    };
    await dispatchRoute(task('x'), r.deps);
    assert.match(rawAtSend, /"id":"id1"/);
    assert.equal(parseItems(r.store.raw).length, 0); // gone after the ack
  });

  it('survives an app restart: a new outbox over the same store still holds the item', async () => {
    const r = rig();
    r.pc.up = false;
    await dispatchRoute(task('собери'), r.deps);
    const reopened = new MateOutbox(r.store, () => 1_000_000);
    const items = await reopened.list();
    assert.equal(items.length, 1);
    assert.equal(items[0].text, 'собери');
  });

  it('the link comes back: everything goes out in the order it was asked', async () => {
    const r = rig();
    r.pc.up = false;
    await dispatchRoute(task('первое'), r.deps);
    await dispatchRoute({ route: 'remember', say: 'ок', task: 'второе' }, r.deps);
    await dispatchRoute(task('третье'), r.deps);
    r.pc.up = true;
    const report = await r.outbox.flush(async (item) => {
      await r.pc.sendText(pcMessage(item), item.id);
      return 'sent';
    });
    assert.deepEqual(report.sent.map((i) => i.text), ['первое', 'второе', 'третье']);
    assert.equal(report.left, 0);
    assert.deepEqual(r.pc.texts.map((m) => m.id), ['id1', 'id2', 'id3']);
  });

  it('a new task asked after the link returned waits behind the old ones (order)', async () => {
    const r = rig();
    r.pc.up = false;
    await dispatchRoute(task('старое'), r.deps);
    r.pc.up = true;
    const d = await dispatchRoute(task('новое'), r.deps);
    assert.equal(d.outcome, 'sent');
    assert.deepEqual(r.pc.texts.map((m) => m.text.split(': ').pop()), ['старое', 'новое']);
    assert.equal(d.flushed?.sent.length, 2);
    // the old one is reported for Mate to mention, the new one is not double-counted
    assert.equal(flushSay(d.flushed!.sent.filter((i) => i.id !== d.itemId), []), 'Передал на ПК: старое');
  });

  it('a send that fails because the PC dropped mid-way is queued, not lost', async () => {
    const r = rig();
    r.pc.failWith = Object.assign(new Error('UNREACHABLE'), { status: 0 });
    const d = await dispatchRoute(task('собери'), r.deps);
    assert.equal(d.outcome, 'queued');
    assert.equal((await r.outbox.list()).length, 1);
    r.pc.failWith = null;
    const rep = await r.outbox.flush(async (item) => {
      await r.pc.sendText(pcMessage(item), item.id);
      return 'sent';
    });
    assert.equal(rep.sent.length, 1);
  });

  it('a stopped flush leaves the rest untouched and does not count against the item', async () => {
    const r = rig();
    r.pc.up = false;
    await dispatchRoute(task('а'), r.deps);
    await dispatchRoute(task('б'), r.deps);
    let calls = 0;
    const rep = await r.outbox.flush(async () => (++calls, 'retry'));
    assert.equal(calls, 1);
    assert.equal(rep.stopped, true);
    assert.equal(rep.left, 2);
    assert.equal((await r.outbox.list())[0].attempts, 0);
  });
});

describe('dispatch: the PC refuses', () => {
  it('a 4xx about the request drops it and says so (a queue must not block forever)', async () => {
    const r = rig();
    r.pc.failWith = Object.assign(new Error('bad'), { status: 400 });
    const d = await dispatchRoute(task('что-то непонятное'), r.deps);
    assert.equal(d.outcome, 'rejected');
    assert.match(d.spoken, /^ПК не принял это:/);
    assert.equal(await r.outbox.size(), 0);
  });

  it('401/403 mean the phone must be paired again; 409, 429 and 5xx mean the PC asks to wait; no answer is a dropped link', () => {
    for (const status of [401, 403]) assert.equal(classifyError({ status }), 'pairing', String(status));
    for (const status of [409, 429, 500, 502, 503]) assert.equal(classifyError({ status }), 'backoff', String(status));
    for (const status of [0, undefined]) assert.equal(classifyError({ status }), 'retry', String(status));
    for (const status of [400, 404, 413, 422]) assert.equal(classifyError({ status }), 'rejected', String(status));
    assert.equal(classifyError(new Error('boom')), 'retry');
    assert.equal(classifyError(null), 'retry');
  });
});

describe('dispatch: the PC answers, but not with a yes', () => {
  it('401 is not "no link": the owner hears that the phone must be paired again, the item waits', async () => {
    const r = rig();
    r.pc.failWith = Object.assign(new Error('unauthorized'), { status: 401 });
    const d = await dispatchRoute(task('собери новую версию'), r.deps);
    assert.equal(d.outcome, 'queued');
    assert.doesNotMatch(d.spoken, /Связи с ПК нет/);
    assert.equal(d.spoken, 'ПК не пускает телефон: нужна перепривязка. Передам после неё: собери новую версию');
    const [item] = await r.outbox.list();
    assert.equal(item.text, 'собери новую версию');
    assert.equal(item.lastError, 'needs_pairing');
    // after re-pairing the item goes out
    r.pc.failWith = null;
    const rep = await r.outbox.flush(deliverWith(r.pc));
    assert.equal(rep.sent.length, 1);
    assert.equal(r.pc.texts.length, 1);
  });

  it('5xx is not "no link": counted, backed off, and the next item waits behind it (order)', async () => {
    const r = rig();
    r.pc.failWith = Object.assign(new Error('boom'), { status: 503 });
    const d = await dispatchRoute(task('собери'), r.deps);
    assert.equal(d.outcome, 'queued');
    assert.equal(d.spoken, 'ПК отвечает с ошибкой. Передам позже: собери');
    const [item] = await r.outbox.list();
    assert.equal(item.attempts, 1);
    assert.equal(item.lastError, 'pc_error');
    // the PC is fine again, but the same moment is inside the backoff: no request goes out
    r.pc.failWith = null;
    const d2 = await dispatchRoute(task('новое'), r.deps);
    assert.equal(d2.spoken, 'ПК отвечает с ошибкой. Передам позже: новое');
    assert.equal(r.pc.texts.length, 0);
    assert.equal((await r.outbox.list()).length, 2);
    // once the backoff has passed, the queue goes out in order
    r.tick(backoffMs(1));
    const rep = await r.outbox.flush(deliverWith(r.pc));
    assert.deepEqual(rep.sent.map((i) => i.text), ['собери', 'новое']);
    assert.equal(rep.stop, null);
  });

  it('the backoff grows with each failed attempt and is capped', () => {
    assert.equal(backoffMs(1), 30_000);
    assert.equal(backoffMs(2), 60_000);
    assert.equal(backoffMs(3), 120_000);
    assert.equal(backoffMs(50), OUTBOX_LIMITS.backoffMaxMs);
  });
});

describe('dispatch: stale items are reported, never silently gone', () => {
  it('an item that goes stale while the link is down shows up in the dispatch result', async () => {
    const r = rig();
    r.pc.up = false;
    await dispatchRoute(task('старое'), r.deps);
    r.tick(OUTBOX_LIMITS.maxAgeMs + HOUR);
    const d = await dispatchRoute(task('новое'), r.deps);
    assert.deepEqual(d.dropped?.map((i) => i.text), ['старое']);
    assert.equal(flushSay([], [], d.dropped), 'Сброшено из очереди без передачи на ПК: старое.');
  });

  it('an item dropped by list() is still in the next flush report', async () => {
    let t = 0;
    const o = new MateOutbox(memoryStore(), () => t);
    await o.add({ id: 'old', kind: 'pc_task', text: 'давно', createdAt: 0, attempts: 0 });
    t = OUTBOX_LIMITS.maxAgeMs + HOUR;
    assert.equal((await o.list()).length, 0);
    const rep = await o.flush(async () => 'sent');
    assert.deepEqual(rep.dropped.map((i) => i.id), ['old']);
    assert.equal(rep.sent.length, 0);
    assert.equal((await o.flush(async () => 'sent')).dropped.length, 0);
  });
});

describe('outbox: limits', () => {
  const item = (id: string, text: string, at: number): OutboxItem => ({ id, kind: 'pc_task', text, createdAt: at, attempts: 0 });

  it('the same request twice within minutes is one request', async () => {
    const r = rig();
    r.pc.up = false;
    const a = await dispatchRoute(task('собери'), r.deps);
    r.tick(60_000);
    const b = await dispatchRoute(task('собери'), r.deps);
    assert.equal(a.outcome, 'queued');
    assert.equal(b.outcome, 'duplicate');
    assert.equal(await r.outbox.size(), 1);
    r.tick(OUTBOX_LIMITS.dedupeMs);
    assert.equal((await dispatchRoute(task('собери'), r.deps)).outcome, 'queued');
  });

  it('same text, different route kind = different requests', async () => {
    const r = rig();
    r.pc.up = false;
    await dispatchRoute(task('купить молоко'), r.deps);
    const m = await dispatchRoute({ route: 'remember', say: 'ок', task: 'купить молоко' }, r.deps);
    assert.equal(m.outcome, 'queued');
    assert.equal(await r.outbox.size(), 2);
  });

  it('over the cap the OLDEST goes and is reported', async () => {
    const o = new MateOutbox(memoryStore(), () => 5_000);
    for (let i = 0; i < OUTBOX_LIMITS.maxItems; i += 1) await o.add(item(`i${i}`, `t${i}`, 5_000));
    const r = await o.add(item('new', 'fresh', 5_000));
    assert.equal(r.queued, true);
    assert.deepEqual(r.dropped.map((d) => d.id), ['i0']);
    assert.equal(await o.size(), OUTBOX_LIMITS.maxItems);
  });

  it('a request older than three days is stale and is dropped, not sent', async () => {
    let t = 0;
    const o = new MateOutbox(memoryStore(), () => t);
    await o.add(item('old', 'давно', 0));
    t = OUTBOX_LIMITS.maxAgeMs + HOUR;
    assert.equal(await o.size(), 0);
  });

  it('a corrupt store is an empty queue, never a crash', async () => {
    for (const raw of ['{', 'null', '[1,2]', '[{"kind":"evil","id":"x","text":"y"}]', '[{"kind":"pc_task","id":"x"}]']) {
      assert.deepEqual(parseItems(raw), [], raw);
    }
    assert.equal(parseItems('[{"kind":"pc_task","id":"x","text":"y","createdAt":1,"attempts":0}]').length, 1);
  });

  it('two flushes at once share one run (no double send)', async () => {
    const r = rig();
    r.pc.up = false;
    await dispatchRoute(task('одно'), r.deps);
    let sends = 0;
    const deliver = async () => {
      sends += 1;
      await new Promise((res) => setTimeout(res, 5));
      return 'sent' as const;
    };
    const [a, b] = await Promise.all([r.outbox.flush(deliver), r.outbox.flush(deliver)]);
    assert.equal(sends, 1);
    assert.equal(a, b);
  });
});

describe('dispatch: spoken lines', () => {
  it('say what was queued, kept short', () => {
    assert.match(queuedSay({ kind: 'remember', text: 'x' }), /^Связи с ПК нет\. Запомню/);
    assert.ok(queuedSay({ kind: 'pc_task', text: 'слово '.repeat(60) }).length < 160);
  });

  it('flushSay is silent for nothing, specific for one, a count for many', () => {
    const i = (t: string): OutboxItem => ({ id: t, kind: 'pc_task', text: t, createdAt: 0, attempts: 0 });
    assert.equal(flushSay([], []), null);
    assert.equal(flushSay([i('собери')], []), 'Передал на ПК: собери');
    assert.equal(flushSay([i('а'), i('б')], [i('в')]), 'Связь появилась, передал на ПК: 2. ПК не принял: 1.');
  });

  it('cardFor keeps the whole task in the body', () => {
    const long = 'очень '.repeat(60) + 'важно';
    const c = cardFor({ text: long });
    assert.ok(c.title.length <= 71);
    assert.ok(c.body.startsWith(long));
  });
});
