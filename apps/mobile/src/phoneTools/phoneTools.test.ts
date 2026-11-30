/**
 * The agent's phone tools on the phone side (MATE-A3), against a FAKE phone and a FAKE socket: the wire, the owner's
 * switch, the confirmations, every tool's answer, and the whole path «socket frame → runner → ack + result frames».
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BridgeSocket, helloFrame } from '../bridge/socket';
import { PHONE_TOOL_NAMES, advertise, parsePhoneCmd, resultFrame, type PhoneCmd, type PhoneToolName } from './protocol';
import { PromptStore, type PromptAnswer, type PromptSpec } from './prompts';
import { PhoneToolRunner, formatSeconds, routePhoneEvent, type LocateOutcome, type PhoneToolDeps, type SpeakOutcome } from './runner';
import { PHONE_TOOLS_KEY, parsePhoneToolsEnabled, serializePhoneToolsEnabled } from './prefs';

type Frame = Record<string, unknown>;

interface Fake {
  deps: PhoneToolDeps;
  state: { enabled: boolean; active: boolean; clock: number; available: Set<PhoneToolName> };
  notes: Array<{ key: string; title: string; text: string; urgent: boolean }>;
  prompts: PromptSpec[];
  answers: PromptAnswer[]; // what the owner will tap, in order
  calls: string[];
  timer: 'ok' | 'unavailable' | 'failed';
  alarm: 'ok' | 'unavailable' | 'failed';
  event: 'ok' | 'unavailable' | 'failed';
  /** The owner's sensor switches: both on by default in the fake, so the older tests keep their meaning. */
  sensors: { geo: boolean; calendar: boolean; why: string };
  /** Which sensor switches the runner looked at, in order. */
  gates: string[];
  speak: SpeakOutcome;
  url: boolean;
  locate: LocateOutcome;
}

function fake(over: Partial<Fake> = {}): Fake {
  const f: Fake = {
    state: { enabled: true, active: true, clock: 1_000_000, available: new Set(PHONE_TOOL_NAMES) },
    notes: [], prompts: [], answers: [], calls: [], timer: 'ok', alarm: 'ok', event: 'ok',
    sensors: { geo: true, calendar: true, why: '' }, gates: [],
    speak: { state: 'done' }, url: true,
    locate: { state: 'done', latitude: 55.75, longitude: 37.62, accuracyM: 1800, atMs: 1_700_000_000_000 },
    deps: undefined as unknown as PhoneToolDeps,
    ...over,
  };
  f.deps = {
    enabled: () => f.state.enabled,
    sensorGate: (id) => {
      f.gates.push(id);
      return f.sensors[id] ? { allowed: true, reason: '' } : { allowed: false, reason: f.sensors.why || `off:${id}` };
    },
    appActive: () => f.state.active,
    now: () => f.state.clock,
    available: () => f.state.available,
    notify: (key, title, text, urgent) => {
      f.notes.push({ key, title, text, urgent });
      return true;
    },
    prompt: async (spec) => {
      f.prompts.push(spec);
      return f.answers.shift() ?? { type: 'dismissed' };
    },
    speak: async (text) => {
      f.calls.push(`speak:${text}`);
      return f.speak;
    },
    setTimer: (s, l) => {
      f.calls.push(`timer:${s}:${l}`);
      return f.timer;
    },
    setAlarm: (h, m, l) => {
      f.calls.push(`alarm:${h}:${m}:${l}`);
      return f.alarm;
    },
    openCalendarEvent: (title, s, e, loc, desc) => {
      f.calls.push(`event:${title}:${s}:${e}:${loc}:${desc}`);
      return f.event;
    },
    openUrl: async (u) => {
      f.calls.push(`open:${u}`);
      return f.url;
    },
    locate: async () => {
      f.calls.push('locate');
      return f.locate;
    },
  };
  return f;
}

const cmd = (tool: PhoneToolName, args: Record<string, unknown> = {}, id = 'c1', ttlMs = 10_000): PhoneCmd => ({ id, tool, args, ttlMs });

async function run(f: Fake, c: PhoneCmd): Promise<Frame[]> {
  const out: Frame[] = [];
  await new PhoneToolRunner(f.deps).handle(c, (fr) => (out.push(fr), true));
  return out;
}

const resultOf = (frames: Frame[]) => frames.find((x) => x.type === 'phone.result') as Frame;

describe('wire', () => {
  it('parses a command and clamps the patience', () => {
    const c = parsePhoneCmd({ type: 'phone.cmd', id: 'a1', tool: 'timer', args: { seconds: 5 }, ttlMs: 99_999_999 });
    assert.deepEqual(c, { id: 'a1', tool: 'timer', args: { seconds: 5 }, ttlMs: 600_000 });
  });

  it('refuses what it cannot read', () => {
    for (const bad of [null, 'x', { type: 'phone.cmd' }, { type: 'phone.cmd', id: '', tool: 'timer' },
      { type: 'phone.cmd', id: 'a', tool: 'snapshot' }, { type: 'phone.cmd', id: 'a', tool: 'rm -rf' },
      { type: 'phone.result', id: 'a', tool: 'timer' }, { type: 'phone.cmd', id: 'x'.repeat(65), tool: 'timer' }]) {
      assert.equal(parsePhoneCmd(bad), null, JSON.stringify(bad));
    }
    assert.deepEqual(parsePhoneCmd({ type: 'phone.cmd', id: 'a', tool: 'location', args: [1] })?.args, {});
  });

  it('result frames carry only what the PC reads', () => {
    assert.deepEqual(resultFrame('i', { ok: true, status: 'done', result: { a: 1 } }), { type: 'phone.result', id: 'i', ok: true, status: 'done', result: { a: 1 } });
    const r = resultFrame('i', { ok: false, status: 'denied', error: 'x'.repeat(500) });
    assert.equal((r.error as string).length, 300);
  });

  it('advertises only what this build can do, in the PC\'s order', () => {
    assert.deepEqual(advertise(new Set(['location', 'notify'] as PhoneToolName[])), ['notify', 'location']);
    assert.deepEqual(advertise(new Set()), []);
  });

  it('hello carries phoneTools only when there are some', () => {
    assert.deepEqual(helloFrame(0, 't', ['notify']).phoneTools, ['notify']);
    assert.equal('phoneTools' in helloFrame(0, 't', []), false);
    assert.equal('phoneTools' in helloFrame(0, 't'), false);
  });

  it('the owner\'s switch is ON until an explicit 0', () => {
    assert.equal(PHONE_TOOLS_KEY, 'phone_tools_enabled');
    assert.equal(parsePhoneToolsEnabled(null), true);
    assert.equal(parsePhoneToolsEnabled('1'), true);
    assert.equal(parsePhoneToolsEnabled('0'), false);
    assert.equal(serializePhoneToolsEnabled(false), '0');
  });
});

describe('runner: every command is acked first, answered once', () => {
  it('ack precedes the result; a repeated id is ignored', async () => {
    const f = fake();
    const runner = new PhoneToolRunner(f.deps);
    const out: Frame[] = [];
    const send = (fr: Frame) => (out.push(fr), true);
    await runner.handle(cmd('notify', { text: 'hi' }), send);
    await runner.handle(cmd('notify', { text: 'hi' }), send);
    assert.deepEqual(out.map((x) => x.type), ['phone.ack', 'phone.result']);
    assert.equal(f.notes.length, 1);
  });

  it('switch off → denied for everything, nothing runs', async () => {
    for (const tool of PHONE_TOOL_NAMES) {
      const f = fake();
      f.state.enabled = false;
      const out = await run(f, cmd(tool, { text: 'x', question: 'q', seconds: 5, url: 'https://e.org', reason: 'r' }));
      const r = resultOf(out);
      assert.equal(r.status, 'denied', tool);
      assert.equal(r.ok, false);
      assert.deepEqual([f.notes.length, f.calls.length, f.prompts.length], [0, 0, 0], tool);
    }
  });

  it('a tool this APK cannot do → unavailable', async () => {
    const f = fake();
    f.state.available.delete('timer');
    assert.equal(resultOf(await run(f, cmd('timer', { seconds: 5 }))).status, 'unavailable');
    assert.deepEqual(f.calls, []);
  });

  it('a runner that blows up still answers (failed)', async () => {
    const f = fake();
    f.deps.notify = () => {
      throw new Error('boom');
    };
    const out = await run(f, cmd('notify', { text: 'x' }));
    assert.equal(resultOf(out).status, 'failed');
  });
});

describe('notify', () => {
  it('shows the text with the title and urgency', async () => {
    const f = fake();
    const r = resultOf(await run(f, cmd('notify', { title: 'Сборка', text: 'готово', urgent: true })));
    assert.equal(r.ok, true);
    assert.deepEqual(f.notes, [{ key: 'phone-c1', title: 'Сборка', text: 'готово', urgent: true }]);
  });
});

describe('ask', () => {
  it('a tapped option comes back as `choice`', async () => {
    const f = fake({ answers: [{ type: 'choice', value: 'Да' }] });
    const r = resultOf(await run(f, cmd('ask', { question: 'Деплоим?', options: ['Да', 'Нет'], timeoutS: 30 }, 'a1', 35_000)));
    assert.deepEqual(r.result, { choice: 'Да' });
    const p = f.prompts[0];
    assert.equal(p.kind, 'ask');
    if (p.kind === 'ask') assert.deepEqual([p.options, p.freeText, p.ttlMs], [['Да', 'Нет'], false, 30_000]);
  });

  it('without options the owner types: `text`', async () => {
    const f = fake({ answers: [{ type: 'text', value: 'в 18:00' }] });
    const r = resultOf(await run(f, cmd('ask', { question: 'Когда?', options: [], timeoutS: 60 })));
    assert.deepEqual(r.result, { text: 'в 18:00' });
    const p = f.prompts[0];
    if (p.kind === 'ask') assert.equal(p.freeText, true);
  });

  it('closed / timed out → dismissed, not ok', async () => {
    for (const a of [{ type: 'dismissed' }, { type: 'timeout' }] as PromptAnswer[]) {
      const r = resultOf(await run(fake({ answers: [a] }), cmd('ask', { question: 'q', timeoutS: 10 })));
      assert.deepEqual([r.ok, r.status], [false, 'dismissed']);
    }
  });

  it('app in the background → the owner is told, the agent hears needs_foreground (no prompt hangs)', async () => {
    const f = fake();
    f.state.active = false;
    const r = resultOf(await run(f, cmd('ask', { question: 'Деплоим?', options: ['Да'] })));
    assert.equal(r.status, 'needs_foreground');
    assert.equal(f.prompts.length, 0);
    assert.match(f.notes[0].text, /Деплоим\?/);
  });
});

describe('speak', () => {
  it('done / failed / unavailable map through', async () => {
    assert.equal(resultOf(await run(fake(), cmd('speak', { text: 'привет', language: 'ru-RU' }))).status, 'done');
    assert.equal(resultOf(await run(fake({ speak: { state: 'unavailable', error: 'no_tts_engine' } }), cmd('speak', { text: 'x' }))).status, 'unavailable');
    const t = resultOf(await run(fake({ speak: { state: 'timeout' } }), cmd('speak', { text: 'x' })));
    assert.deepEqual([t.ok, t.status], [false, 'failed']);
  });
});

describe('timer', () => {
  it('starts the system timer with seconds and label', async () => {
    const f = fake();
    const r = resultOf(await run(f, cmd('timer', { seconds: 600, label: 'чай' })));
    assert.deepEqual(f.calls, ['timer:600:чай']);
    assert.deepEqual(r.result, { seconds: 600, label: 'чай' });
  });

  it('app in the background → notice + needs_foreground, the clock is not touched', async () => {
    const f = fake();
    f.state.active = false;
    const r = resultOf(await run(f, cmd('timer', { seconds: 90 })));
    assert.equal(r.status, 'needs_foreground');
    assert.deepEqual(f.calls, []);
    assert.match(f.notes[0].text, /1 мин 30 с/);
  });

  it('no clock app / a refusal / a silly length', async () => {
    assert.equal(resultOf(await run(fake({ timer: 'unavailable' }), cmd('timer', { seconds: 5 }))).status, 'unavailable');
    assert.equal(resultOf(await run(fake({ timer: 'failed' }), cmd('timer', { seconds: 5 }))).status, 'failed');
    const f = fake();
    assert.equal(resultOf(await run(f, cmd('timer', { seconds: 0 }))).status, 'failed');
    assert.equal(resultOf(await run(f, cmd('timer', { seconds: 90_000 }))).status, 'failed');
    assert.deepEqual(f.calls, []);
  });

  it('formats lengths a person says', () => {
    assert.deepEqual([45, 60, 90, 600, 3600, 5400, 7200].map(formatSeconds), ['45 с', '1 мин', '1 мин 30 с', '10 мин', '1 ч', '1 ч 30 мин', '2 ч']);
  });
});

describe('open_url: only after a tap, only http(s)', () => {
  it('yes → opens', async () => {
    const f = fake({ answers: [{ type: 'yes' }] });
    const r = resultOf(await run(f, cmd('open_url', { url: 'https://example.org/a' })));
    assert.equal(r.ok, true);
    assert.deepEqual(f.calls, ['open:https://example.org/a']);
    assert.match((f.prompts[0] as { text: string }).text, /example\.org/);
  });

  it('no / dismissed / timeout → denied, nothing opened', async () => {
    for (const a of [{ type: 'no' }, { type: 'dismissed' }, { type: 'timeout' }] as PromptAnswer[]) {
      const f = fake({ answers: [a] });
      const r = resultOf(await run(f, cmd('open_url', { url: 'https://example.org' })));
      assert.deepEqual([r.ok, r.status], [false, 'denied']);
      assert.deepEqual(f.calls, []);
    }
  });

  it('a non-web scheme never reaches the prompt', async () => {
    for (const url of ['javascript:alert(1)', 'intent://x#Intent;end', 'file:///etc/passwd', 'tel:112', 'nonsense']) {
      const f = fake({ answers: [{ type: 'yes' }] });
      const r = resultOf(await run(f, cmd('open_url', { url })));
      assert.equal(r.status, 'failed', url);
      assert.deepEqual([f.prompts.length, f.calls.length], [0, 0], url);
    }
  });

  it('background → needs_foreground with a notice', async () => {
    const f = fake({ answers: [{ type: 'yes' }] });
    f.state.active = false;
    const r = resultOf(await run(f, cmd('open_url', { url: 'https://example.org' })));
    assert.equal(r.status, 'needs_foreground');
    assert.deepEqual([f.prompts.length, f.calls.length], [0, 0]);
  });
});

describe('location: the owner confirms EVERY time', () => {
  it('yes → one fix, ISO time, accuracy', async () => {
    const f = fake({ answers: [{ type: 'yes' }] });
    const r = resultOf(await run(f, cmd('location', { reason: 'погода' }, 'l1', 90_000)));
    assert.deepEqual(r.result, { latitude: 55.75, longitude: 37.62, accuracy_m: 1800, at: '2023-11-14T22:13:20.000Z' });
    assert.match((f.prompts[0] as { text: string }).text, /погода/);
  });

  it('refusal → denied and the position is never read', async () => {
    for (const a of [{ type: 'no' }, { type: 'dismissed' }, { type: 'timeout' }] as PromptAnswer[]) {
      const f = fake({ answers: [a] });
      const r = resultOf(await run(f, cmd('location', {})));
      assert.deepEqual([r.ok, r.status], [false, 'denied']);
      assert.deepEqual(f.calls, [], 'no locate call without a yes');
    }
  });

  it('a second call asks again (no remembered consent)', async () => {
    const f = fake({ answers: [{ type: 'yes' }, { type: 'no' }] });
    const runner = new PhoneToolRunner(f.deps);
    const out: Frame[] = [];
    const send = (fr: Frame) => (out.push(fr), true);
    await runner.handle(cmd('location', {}, 'l1'), send);
    await runner.handle(cmd('location', {}, 'l2'), send);
    assert.equal(f.prompts.length, 2);
    assert.equal(f.calls.filter((c) => c === 'locate').length, 1);
  });

  it('Android permission refused / location off / no fix', async () => {
    const cases: Array<[LocateOutcome, string, string]> = [
      [{ state: 'denied', error: 'permission' }, 'denied', 'Android'],
      [{ state: 'unavailable', error: 'location_off' }, 'unavailable', 'выключена'],
      [{ state: 'timeout' }, 'failed', 'вовремя'],
    ];
    for (const [locate, status, words] of cases) {
      const r = resultOf(await run(fake({ answers: [{ type: 'yes' }], locate }), cmd('location', {})));
      assert.equal(r.status, status);
      assert.match(String(r.error), new RegExp(words));
    }
  });

  it('background → needs_foreground, no prompt, no read', async () => {
    const f = fake({ answers: [{ type: 'yes' }] });
    f.state.active = false;
    const r = resultOf(await run(f, cmd('location', {})));
    assert.equal(r.status, 'needs_foreground');
    assert.deepEqual([f.prompts.length, f.calls.length], [0, 0]);
  });

  it('the answer text never carries the position when denied', async () => {
    const f = fake({ answers: [{ type: 'no' }] });
    const out = await run(f, cmd('location', {}));
    assert.doesNotMatch(JSON.stringify(out), /55\.75|37\.62/);
  });
});

describe('sensor switches (MATE-A4): geo and calendar fail closed', () => {
  it('geo off → location is denied BEFORE any prompt and nothing is read', async () => {
    const f = fake({ sensors: { geo: false, calendar: true, why: 'геолокация выключена' }, answers: [{ type: 'yes' }] });
    const r = resultOf(await run(f, cmd('location', { reason: 'погода' })));
    assert.deepEqual([r.ok, r.status, r.error], [false, 'denied', 'геолокация выключена']);
    assert.deepEqual([f.prompts.length, f.calls.length], [0, 0], 'no confirmation shown, no fix read');
    assert.deepEqual(f.gates, ['geo']);
  });

  it('geo on keeps the owner\'s tap on EVERY call (the flag is permission to ask, not consent to read)', async () => {
    const f = fake({ answers: [{ type: 'no' }] });
    const r = resultOf(await run(f, cmd('location', {})));
    assert.equal(r.status, 'denied');
    assert.equal(f.prompts.length, 1);
    assert.deepEqual(f.calls, []);
  });

  it('calendar off → timer, alarm and event are denied and the clock/calendar are never touched', async () => {
    for (const [tool, args] of [
      ['timer', { seconds: 60 }],
      ['alarm', { hour: 7, minute: 30 }],
      ['event', { title: 'Врач', startMs: 1_000, endMs: 2_000 }],
    ] as Array<[PhoneToolName, Record<string, unknown>]>) {
      const f = fake({ sensors: { geo: true, calendar: false, why: 'календарь выключен' } });
      const r = resultOf(await run(f, cmd(tool, args)));
      assert.deepEqual([r.ok, r.status], [false, 'denied'], tool);
      assert.deepEqual(f.calls, [], tool);
      assert.deepEqual(f.gates, ['calendar'], tool);
    }
  });

  it('notify / ask / speak / open_url do not ask the sensor switches', async () => {
    const f = fake({ sensors: { geo: false, calendar: false, why: 'off' }, answers: [{ type: 'choice', value: 'a' }] });
    await run(f, cmd('notify', { text: 'x' }));
    await run(f, cmd('ask', { question: 'q', options: ['a'] }, 'c2'));
    await run(f, cmd('speak', { text: 'x' }, 'c3'));
    assert.deepEqual(f.gates, []);
  });

  it('the master switch still wins: off → denied before the sensor switch is read', async () => {
    const f = fake();
    f.state.enabled = false;
    await run(f, cmd('location', {}));
    assert.deepEqual(f.gates, []);
  });
});

describe('alarm', () => {
  it('sets the alarm through the system clock with hour, minute and label', async () => {
    const f = fake();
    const r = resultOf(await run(f, cmd('alarm', { hour: 7, minute: 5, label: 'подъём' })));
    assert.deepEqual(f.calls, ['alarm:7:5:подъём']);
    assert.deepEqual(r.result, { time: '07:05', label: 'подъём' });
  });

  it('app in the background → notice + needs_foreground, the clock is not touched', async () => {
    const f = fake();
    f.state.active = false;
    const r = resultOf(await run(f, cmd('alarm', { hour: 6, minute: 0 })));
    assert.equal(r.status, 'needs_foreground');
    assert.deepEqual(f.calls, []);
    assert.match(f.notes[0].text, /06:00/);
  });

  it('a silly time never reaches the clock; no clock app / a refusal map through', async () => {
    const f = fake();
    for (const a of [{ hour: 24, minute: 0 }, { hour: -1, minute: 0 }, { hour: 7, minute: 60 }, {}, { hour: '7', minute: '0' }]) {
      assert.equal(resultOf(await run(f, cmd('alarm', a, `a${JSON.stringify(a)}`))).status, 'failed', JSON.stringify(a));
    }
    assert.deepEqual(f.calls, []);
    assert.equal(resultOf(await run(fake({ alarm: 'unavailable' }), cmd('alarm', { hour: 7, minute: 0 }))).status, 'unavailable');
    assert.equal(resultOf(await run(fake({ alarm: 'failed' }), cmd('alarm', { hour: 7, minute: 0 }))).status, 'failed');
  });
});

describe('event: a calendar draft the owner saves', () => {
  const ok = { title: 'Врач', startMs: 1_800_000_000_000, endMs: 1_800_003_600_000, location: 'Клиника', description: 'взять полис' };

  it('opens the editor with the draft', async () => {
    const f = fake();
    const r = resultOf(await run(f, cmd('event', ok)));
    assert.deepEqual(f.calls, [`event:Врач:${ok.startMs}:${ok.endMs}:Клиника:взять полис`]);
    assert.equal(r.ok, true);
    assert.match(String((r.result as { note: string }).note), /owner/);
  });

  it('no title / end not after start / not numbers → failed, the calendar is not opened', async () => {
    const f = fake();
    for (const a of [{ ...ok, title: '  ' }, { ...ok, endMs: ok.startMs }, { ...ok, startMs: 'x' }, { ...ok, startMs: 0 }, {}]) {
      assert.equal(resultOf(await run(f, cmd('event', a, `e${JSON.stringify(a)}`))).status, 'failed', JSON.stringify(a));
    }
    assert.deepEqual(f.calls, []);
  });

  it('background → notice, needs_foreground; no calendar → unavailable', async () => {
    const f = fake();
    f.state.active = false;
    assert.equal(resultOf(await run(f, cmd('event', ok))).status, 'needs_foreground');
    assert.match(f.notes[0].text, /Врач/);
    assert.equal(resultOf(await run(fake({ event: 'unavailable' }), cmd('event', ok))).status, 'unavailable');
  });
});

describe('prompt store', () => {
  it('one at a time, each answered once, the clock ends the unanswered', async () => {
    const timers: Array<{ fn: () => void; ms: number; cancelled: boolean }> = [];
    const store = new PromptStore((fn, ms) => {
      const t = { fn, ms, cancelled: false };
      timers.push(t);
      return () => {
        t.cancelled = true;
      };
    });
    const a = store.open({ kind: 'confirm', title: 'A', text: '', yes: 'y', no: 'n', ttlMs: 5000 });
    const b = store.open({ kind: 'ask', title: 'B', text: '', options: ['x'], freeText: false, ttlMs: 7000 });
    assert.equal(store.current()?.spec.title, 'A');
    assert.equal(store.size(), 2);
    assert.equal(store.answer(store.current()!.id, { type: 'yes' }), true);
    assert.deepEqual(await a, { type: 'yes' });
    assert.equal(store.current()?.spec.title, 'B');
    assert.equal(timers[0].cancelled, true);
    timers[1].fn(); // B's clock runs out
    assert.deepEqual(await b, { type: 'timeout' });
    assert.equal(store.current(), null);
    assert.equal(store.answer(1, { type: 'yes' }), false, 'a second answer is refused');
  });

  it('dismissAll ends everything open as dismissed and notifies subscribers', async () => {
    const store = new PromptStore(() => () => {});
    let n = 0;
    store.subscribe(() => n++);
    const p = store.open({ kind: 'confirm', title: 'A', text: '', yes: 'y', no: 'n', ttlMs: 5000 });
    store.dismissAll();
    assert.deepEqual(await p, { type: 'dismissed' });
    assert.equal(n, 2);
  });
});

describe('end to end on a fake socket', () => {
  class FakeWs {
    static last: FakeWs | null = null;
    readyState = 0;
    sent: Frame[] = [];
    onopen: (() => void) | null = null;
    onmessage: ((ev: { data: string }) => void) | null = null;
    onerror: (() => void) | null = null;
    onclose: (() => void) | null = null;
    constructor(public url: string) {
      FakeWs.last = this;
    }
    send(raw: string) {
      this.sent.push(JSON.parse(raw));
    }
    close() {
      this.readyState = 3;
    }
    open() {
      this.readyState = 1;
      this.onopen?.();
    }
    push(frame: Frame) {
      this.onmessage?.({ data: JSON.stringify(frame) });
    }
  }

  it('hello advertises the tools; a phone.cmd frame comes back as ack then result on the same socket', async () => {
    const f = fake({ answers: [{ type: 'choice', value: 'Нет' }] });
    const runner = new PhoneToolRunner(f.deps);
    const seen: string[] = [];
    const sock: BridgeSocket = new BridgeSocket({
      baseUrl: 'https://127.0.0.1:8097', token: 'tok', getSince: () => 0,
      getPhoneTools: () => advertise(f.state.available),
      WebSocketImpl: FakeWs as unknown as typeof WebSocket, pingMs: 1e9, backoffMinMs: 1e9,
      onEvent: (ev) => {
        seen.push(ev.type);
        routePhoneEvent(runner, ev, (fr) => sock.send(fr));
      },
    });
    assert.equal(sock.send({ type: 'x' }), false, 'nothing is sent on a closed socket');
    sock.start();
    const ws = FakeWs.last!;
    ws.open();
    assert.deepEqual(ws.sent[0].phoneTools, [...PHONE_TOOL_NAMES]);
    assert.equal(ws.sent[0].token, 'tok');

    ws.push({ type: 'phone.cmd', id: 'z9', tool: 'ask', args: { question: 'Ok?', options: ['Да', 'Нет'], timeoutS: 30 }, ttlMs: 35_000 });
    for (let i = 0; i < 10; i++) await Promise.resolve();
    assert.deepEqual(ws.sent.slice(1).map((x) => [x.type, x.id]), [['phone.ack', 'z9'], ['phone.result', 'z9']]);
    assert.deepEqual(ws.sent[2], { type: 'phone.result', id: 'z9', ok: true, status: 'done', result: { choice: 'Нет' } });

    ws.push({ type: 'phone.cmd', id: 'z10', tool: 'snapshot', args: {}, ttlMs: 1000 });
    for (let i = 0; i < 5; i++) await Promise.resolve();
    assert.equal(ws.sent.length, 3, 'an unknown tool is neither acked nor answered');
    assert.equal(seen.includes('phone.cmd'), true);
    sock.stop();
  });
});
