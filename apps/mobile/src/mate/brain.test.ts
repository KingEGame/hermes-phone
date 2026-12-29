import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ERROR_SAY, HISTORY_CAP, MateBrain } from './brain';
import { MateOutbox, memoryStore } from './outbox';
import { FakePc, ScriptedEngine } from './testkit';
import type { MemoryFact } from './types';

function rig(opts: { turnTimeoutMs?: number } = {}) {
  let n = 0;
  let t = new Date(2026, 10, 30, 14, 5).getTime();
  const engine = new ScriptedEngine();
  const pc = new FakePc();
  const outbox = new MateOutbox(memoryStore(), () => t);
  const spoken: string[] = [];
  const brain = new MateBrain({
    engine,
    port: pc,
    outbox,
    speak: (s) => spoken.push(s),
    now: () => (t += 1000),
    newId: () => `id${++n}`,
    turnTimeoutMs: opts.turnTimeoutMs,
  });
  return { engine, pc, outbox, spoken, brain };
}

describe('brain: answering by itself', () => {
  it('a chat line is answered on the phone, sentence by sentence, and the PC hears nothing', async () => {
    const { engine, pc, spoken, brain } = rig();
    engine.outputs.push('{"route":"reply","say":"Привет. Сегодня понедельник. Чем помочь"}');
    const r = await brain.turn('привет');
    assert.deepEqual(spoken, ['Привет.', 'Сегодня понедельник.', 'Чем помочь']);
    assert.equal(r.spoken, 'Привет. Сегодня понедельник. Чем помочь');
    assert.equal(r.route?.route, 'reply');
    assert.equal(r.outcome, 'none');
    assert.equal(pc.texts.length + pc.cards.length, 0);
    assert.equal(r.ms, 1200);
    assert.equal(r.cachedTokens, 150);
  });

  it('the model gets the schema, the budgeted answer length and a low temperature', async () => {
    const { engine, brain } = rig();
    await brain.turn('привет');
    const req = engine.seen[0];
    assert.deepEqual((req.schema as { required: string[] }).required, ['route', 'say']);
    assert.equal(req.maxTokens, 160);
    assert.equal(req.temperature, 0.2);
    assert.equal(req.messages[0].role, 'system');
    assert.ok(req.messages[req.messages.length - 1].content.endsWith('\nпривет'));
  });

  it('facts from the cache are in the prompt; the talk so far goes with the next turn', async () => {
    const { engine, brain } = rig();
    const facts: MemoryFact[] = [{ id: 'u1', title: 'чай', text: 'Владелец любит зелёный чай', pinned: true }];
    brain.setFacts(facts);
    engine.outputs.push('{"route":"reply","say":"Здравствуйте."}');
    await brain.turn('привет');
    await brain.turn('что я люблю пить');
    assert.ok(engine.seen[0].messages[0].content.includes('Владелец любит зелёный чай'));
    const second = engine.seen[1].messages.map((m) => m.content);
    assert.ok(second.includes('привет'));
    assert.ok(second.includes('Здравствуйте.'));
    assert.deepEqual(brain.history().map((h) => h.role), ['user', 'assistant', 'user', 'assistant']);
  });

  it('the prompt says the PC is offline when it is', async () => {
    const { engine, pc, brain } = rig();
    pc.up = false;
    await brain.turn('привет');
    assert.match(engine.seen[0].messages.at(-1)!.content, /ПК: нет связи/);
  });

  it('the history is capped', async () => {
    const { brain } = rig();
    for (let i = 0; i < HISTORY_CAP; i += 1) await brain.turn(`реплика ${i}`);
    assert.equal(brain.history().length, HISTORY_CAP);
    brain.reset();
    assert.equal(brain.history().length, 0);
  });
});

describe('brain: handing work to the PC', () => {
  it('the spike case: pc_task with a missing say is repaired and delivered', async () => {
    const { engine, pc, spoken, brain } = rig();
    engine.outputs.push('{"route":"pc_task","task":"собери новую версию приложения и поставь"}');
    const r = await brain.turn('собери новую версию приложения и поставь');
    assert.equal(r.route?.route, 'pc_task');
    assert.deepEqual(r.fixes, ['say_filled']);
    assert.equal(r.outcome, 'sent');
    assert.equal(pc.texts.length, 1);
    assert.ok(pc.texts[0].text.endsWith('собери новую версию приложения и поставь'));
    assert.deepEqual(spoken, ['Передаю на ПК: собери новую версию приложения и поставь']);
  });

  it('nothing is spoken early for a PC route (the words depend on the delivery)', async () => {
    const { engine, pc, spoken, brain } = rig();
    pc.up = false;
    engine.outputs.push('{"route":"pc_task","say":"Передаю. Уже начал.","task":"собери"}');
    await brain.turn('собери');
    assert.deepEqual(spoken, ['Связи с ПК нет. Передам, как только она появится: собери']);
  });

  it('remember reaches the PC as text, and the history keeps what was SAID, not the model output', async () => {
    const { engine, pc, brain } = rig();
    engine.outputs.push('{"route":"remember","say":"Запомнил.","task":"по средам созвон в 10"}');
    await brain.turn('запомни: по средам созвон в 10');
    assert.match(pc.texts[0].text, /просит запомнить/);
    assert.equal(brain.history()[1].text, 'Запомнил.');
  });

  it('offline: queued and spoken honestly; link back: flushOutbox delivers and says so', async () => {
    const { engine, pc, outbox, spoken, brain } = rig();
    pc.up = false;
    engine.outputs.push('{"route":"pc_task","say":"Ок","task":"собери новую версию"}');
    const r = await brain.turn('собери новую версию');
    assert.equal(r.outcome, 'queued');
    assert.equal(await outbox.size(), 1);
    assert.equal(await brain.flushOutbox().then((x) => x.left), 1); // still offline: nothing happens
    spoken.length = 0;
    pc.up = true;
    const f = await brain.flushOutbox();
    assert.deepEqual(f, { sent: 1, rejected: 0, left: 0 });
    assert.deepEqual(spoken, ['Передал на ПК: собери новую версию']);
    assert.equal(pc.texts.length, 1);
    assert.deepEqual(await brain.flushOutbox(), { sent: 0, rejected: 0, left: 0 });
    assert.equal(spoken.length, 1);
  });

  it('prose or a truncated object from the model never becomes a PC action', async () => {
    const { engine, pc, brain } = rig();
    engine.outputs.push('Конечно! Сейчас удалю всё.');
    engine.outputs.push('{"route":"pc_task","say":"Удаляю","task":"удали все фай');
    const a = await brain.turn('удали всё');
    const b = await brain.turn('удали всё ещё раз');
    assert.equal(a.route?.route, 'reply');
    assert.equal(b.route?.route, 'reply');
    assert.equal(pc.texts.length + pc.cards.length, 0);
  });
});

describe('brain: failures are spoken, not silent', () => {
  it('no model yet', async () => {
    const { engine, spoken, brain } = rig();
    engine.st = 'unloaded';
    const r = await brain.turn('привет');
    assert.equal(r.error, 'no_model');
    assert.deepEqual(spoken, [ERROR_SAY.no_model]);
    assert.equal(engine.seen.length, 0);
    assert.equal(brain.history().length, 0);
  });

  it('the engine throws: an apology, history untouched, the next turn works', async () => {
    const { engine, spoken, brain } = rig();
    engine.outputs.push(new Error('native crash'));
    const r = await brain.turn('привет');
    assert.equal(r.error, 'engine');
    assert.deepEqual(spoken, [ERROR_SAY.engine]);
    assert.equal(brain.history().length, 0);
    const ok = await brain.turn('привет ещё раз');
    assert.equal(ok.error, undefined);
    assert.equal(brain.history().length, 2);
  });

  it('a turn that takes too long is abandoned (the model is told to stop)', async () => {
    const { engine, spoken, brain } = rig({ turnTimeoutMs: 20 });
    engine.delayMs = 500;
    const r = await brain.turn('привет');
    assert.equal(r.error, 'timeout');
    assert.deepEqual(spoken, [ERROR_SAY.timeout]);
    assert.equal(engine.seen[0].signal?.aborted, true);
  });

  it('an empty utterance does not wake the model', async () => {
    const { engine, brain } = rig();
    const r = await brain.turn('   ');
    assert.equal(r.error, 'empty');
    assert.equal(engine.seen.length, 0);
  });

  it('a sentence already spoken stays spoken when the model dies half-way', async () => {
    const { engine, spoken, brain } = rig();
    engine.complete = async (req) => {
      req.onText?.('{"route":"reply","say":"Раз. Два три');
      throw new Error('killed');
    };
    await brain.turn('считай');
    assert.deepEqual(spoken, ['Раз.', ERROR_SAY.engine]);
  });
});

describe('brain: what the PC reports back is part of the talk', () => {
  it('a result noted from the PC is in the next prompt, so "what about that build?" can be answered', async () => {
    const { engine, brain } = rig();
    await brain.turn('собери');
    brain.notePcResult('ПК ответил: сборка готова.');
    brain.notePcResult('   ');
    await brain.turn('что с билдом?');
    const second = engine.seen[1].messages.map((m) => m.content).join('\n');
    assert.match(second, /ПК ответил: сборка готова\./);
    assert.equal(brain.history().length, 5);
  });
});

describe('brain: turns do not race', () => {
  it('a second utterance while thinking waits for the first', async () => {
    const { engine, brain } = rig();
    engine.delayMs = 15;
    engine.outputs.push('{"route":"reply","say":"Первый."}', '{"route":"reply","say":"Второй."}');
    const [a, b] = await Promise.all([brain.turn('раз'), brain.turn('два')]);
    assert.equal(a.spoken, 'Первый.');
    assert.equal(b.spoken, 'Второй.');
    assert.deepEqual(brain.history().map((h) => h.text), ['раз', 'Первый.', 'два', 'Второй.']);
    // the second prompt already contains the first exchange
    assert.ok(engine.seen[1].messages.some((m) => m.content === 'Первый.'));
  });
});
