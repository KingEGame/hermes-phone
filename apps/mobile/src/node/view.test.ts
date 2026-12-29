import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  EMPTY_CARDS,
  LOCAL_QUIET_MS,
  MAX_ASKS,
  MAX_TOASTS,
  PAUSE_MS,
  TOAST_MS,
  STATE_LABEL,
  activeUntil,
  ago,
  clockLabel,
  mateStatus,
  quietLine,
  quietNow,
  reduceCards,
  sensorRows,
  stateHint,
  statusSummary,
  uiState,
  withLocalQuiet,
  type MateStatusInput,
  type NodeUiState,
  type SensorRowsInput,
} from './view';
import { IDLE_INPUT, type IndicatorInput } from './indicators';
import { inQuietHours } from './configCache';
import type { LinkInfo, LinkKind } from './events';
import { fixture } from './testkit';

const link = (kind: LinkKind, reason?: string): LinkInfo => ({ kind, reason, sinceMs: 0, skewMs: 0, rttMs: null, configVersion: 0 });
const NOW = 1_000_000;

describe('Settings state', () => {
  it('maps the channel link to connected / PC offline / re-pair and friends', () => {
    assert.equal(uiState(false, link('live')), 'off');
    assert.equal(uiState(true, null), 'off');
    assert.equal(uiState(true, link('stopped')), 'off');
    assert.equal(uiState(true, link('live')), 'connected');
    assert.equal(uiState(true, link('offline')), 'offline');
    assert.equal(uiState(true, link('repair', 'revoked')), 'repair');
    assert.equal(uiState(true, link('connecting')), 'connecting');
    assert.equal(uiState(true, link('disabled')), 'disabled');
    assert.equal(uiState(true, link('incompatible')), 'incompatible');
    assert.equal(STATE_LABEL.connected, 'Connected');
    assert.equal(STATE_LABEL.offline, 'PC offline');
    assert.equal(STATE_LABEL.repair, 'Re-pair needed');
  });

  it('re-pair hints say why, without a token anywhere', () => {
    assert.match(stateHint('repair', link('repair', 'revoked'))!, /disconnected on the PC/);
    assert.match(stateHint('repair', link('repair', 'no_token'))!, /not paired/);
    assert.match(stateHint('repair', link('repair', 'unauthorized'))!, /no longer accepts/);
    assert.equal(stateHint('connected', link('live')), null);
  });

  it('formats ages and the last status line', () => {
    assert.equal(ago(1000), 'just now');
    assert.equal(ago(12_000), '12 s ago');
    assert.equal(ago(5 * 60_000), '5 min ago');
    assert.equal(ago(3 * 3_600_000), '3 h ago');
    assert.equal(statusSummary(fixture('fact.node.status').payload, 12_000), '78 % · charging · 33.4 °C · Wi-Fi · 12 s ago');
    assert.equal(statusSummary({ battery: { pct: 14.6, charging: false }, sensors_on: { mic: false, camera: false, sensors: false }, config_version: 1 }, 0), '15 % · on battery · just now');
  });
});

describe('in-app cards', () => {
  const tell = (id: string, localExpiresMs = NOW + 600_000) => ({ type: 'tell' as const, id, text: `t-${id}`, urgent: false, expiresMs: 0, localExpiresMs });
  const ask = (q: string, localExpiresMs = NOW + 600_000, options = ['Да', 'Нет']) => ({ type: 'ask' as const, id: `bus:${q}`, questionId: q, text: `q-${q}`, options, urgent: false, expiresMs: 0, localExpiresMs });

  it('a tell is a toast that lasts 8 s or until its own expiry, whichever is first', () => {
    let s = reduceCards(EMPTY_CARDS, tell('a'), NOW);
    assert.equal(s.toasts[0]!.until, NOW + TOAST_MS);
    s = reduceCards(s, tell('b', NOW + 2_000), NOW);
    assert.equal(s.toasts[1]!.until, NOW + 2_000);
    assert.equal(reduceCards(EMPTY_CARDS, tell('c', NOW - 1), NOW), EMPTY_CARDS, 'already expired: nothing');
  });

  it('keeps at most 3 toasts (newest) and prunes expired ones', () => {
    let s = EMPTY_CARDS;
    for (const id of ['a', 'b', 'c', 'd']) s = reduceCards(s, tell(id), NOW);
    assert.deepEqual(s.toasts.map((t) => t.id), ['b', 'c', 'd']);
    assert.equal(s.toasts.length, MAX_TOASTS);
    s = reduceCards(s, { type: 'prune', now: NOW + TOAST_MS + 1 }, NOW);
    assert.deepEqual(s.toasts, []);
  });

  it('an ask is a card with its buttons; the same question again updates the card in place', () => {
    let s = reduceCards(EMPTY_CARDS, ask('q1'), NOW);
    s = reduceCards(s, ask('q2'), NOW);
    s = reduceCards(s, ask('q1', NOW + 900_000, ['Да', 'Нет', 'Позже']), NOW);
    assert.deepEqual(s.asks.map((c) => c.questionId), ['q1', 'q2']);
    assert.deepEqual(s.asks[0]!.options, ['Да', 'Нет', 'Позже']);
    assert.equal(s.asks[0]!.until, NOW + 900_000);
  });

  it('ask.close removes the buttons (answered elsewhere, expired); an unknown close changes nothing', () => {
    let s = reduceCards(EMPTY_CARDS, ask('q1'), NOW);
    const same = reduceCards(s, { type: 'ask_close', questionId: 'zzz', reason: 'unknown' }, NOW);
    assert.equal(same, s);
    s = reduceCards(s, { type: 'ask_close', questionId: 'q1', reason: 'answered', choice: 'Да' }, NOW);
    assert.deepEqual(s.asks, []);
  });

  it('expired asks are pruned; a card that arrives expired never shows; the list is bounded', () => {
    assert.equal(reduceCards(EMPTY_CARDS, ask('late', NOW), NOW), EMPTY_CARDS);
    let s = reduceCards(EMPTY_CARDS, ask('q1', NOW + 1000), NOW);
    s = reduceCards(s, ask('q2'), NOW);
    s = reduceCards(s, { type: 'prune', now: NOW + 1001 }, NOW);
    assert.deepEqual(s.asks.map((c) => c.questionId), ['q2']);
    let many = EMPTY_CARDS;
    for (let i = 0; i < MAX_ASKS + 3; i++) many = reduceCards(many, ask(`q${i}`), NOW);
    assert.equal(many.asks.length, MAX_ASKS);
  });

  it('dismiss and reset', () => {
    let s = reduceCards(EMPTY_CARDS, tell('a'), NOW);
    s = reduceCards(s, { type: 'dismiss_toast', id: 'a' }, NOW);
    assert.deepEqual(s.toasts, []);
    assert.equal(reduceCards(reduceCards(EMPTY_CARDS, ask('q'), NOW), { type: 'reset' }, NOW), EMPTY_CARDS);
  });
});

// ── Mate control panel ──────────────────────────────────────────────────────────────────────────────────────────────
/** A local wall-clock instant (the helpers read local time, so the tests build it the same way). */
const at = (h: number, m = 0, s = 0): number => new Date(2026, 10, 30, h, m, s).getTime();
const minutes = (ms: number): number => new Date(ms).getHours() * 60 + new Date(ms).getMinutes();

/** Indicator facts of a node whose microphone and camera are open. */
function senses(over: { mic?: Partial<IndicatorInput['mic']>; camera?: Partial<IndicatorInput['camera']>; replying?: boolean; pcOffline?: boolean } = {}): IndicatorInput {
  return {
    ...IDLE_INPUT,
    pcOffline: over.pcOffline ?? false,
    replying: over.replying ?? false,
    mic: { present: true, state: 'listening', why: null, gate: false, ...over.mic },
    camera: { present: true, burst: false, result: null, pause: null, ...over.camera },
  };
}

const status = (over: Partial<MateStatusInput> = {}) =>
  mateStatus({ state: 'connected', pausedUntilMs: null, nowMs: at(12), quiet: false, input: senses(), expression: 'calm', ...over });

describe('Mate status line', () => {
  it('one line per state: listening, seeing, speaking, offline, off', () => {
    assert.deepEqual(status(), { kind: 'listening', line: 'Слушаю' });
    assert.deepEqual(status({ input: senses({ camera: { burst: true, result: 'near' } }) }), { kind: 'seeing', line: 'Вижу тебя' });
    assert.deepEqual(status({ expression: 'speaking' }), { kind: 'speaking', line: 'Говорю' });
    assert.equal(status({ input: senses({ replying: true }) }).kind, 'speaking', 'the node speaker is audible even if the face has not caught up');
    assert.deepEqual(status({ state: 'offline' }), { kind: 'offline', line: 'Офлайн' });
    assert.deepEqual(status({ state: 'off' }), { kind: 'off', line: 'Выключен' });
    assert.deepEqual(status({ state: 'connecting' }), { kind: 'connecting', line: 'Подключаюсь…' });
  });

  it('the owner talking beats the camera; speaking beats both', () => {
    const talking = senses({ mic: { gate: true }, camera: { burst: true, result: 'near' } });
    assert.equal(status({ input: talking }).kind, 'listening');
    assert.equal(status({ input: talking, expression: 'speaking' }).kind, 'speaking');
  });

  it('a microphone that is off for quiet hours reads «Тихие часы», not «Слушаю»; with nothing to report it is «На связи»', () => {
    const quietMic = senses({ mic: { state: 'stopped', why: 'quiet_hours' }, camera: { pause: 'quiet_hours' } });
    assert.deepEqual(status({ input: quietMic, quiet: true }), { kind: 'quiet', line: 'Тихие часы' });
    assert.deepEqual(status({ input: quietMic }), { kind: 'idle', line: 'На связи' });
  });

  it('problems with the link are named, and win over the senses', () => {
    assert.equal(status({ state: 'repair' }).line, 'Нужна повторная привязка');
    assert.equal(status({ state: 'disabled' }).line, 'Выключен на ПК');
    assert.equal(status({ state: 'incompatible' }).line, 'Обновите приложение');
  });

  it('a pause wins over everything and names the end; an expired pause is no pause', () => {
    const until = at(14, 5);
    assert.deepEqual(status({ pausedUntilMs: until }), { kind: 'paused', line: 'Пауза до 14:05' });
    assert.equal(status({ pausedUntilMs: until, state: 'off' }).kind, 'paused');
    assert.equal(status({ pausedUntilMs: at(11) }).kind, 'listening');
    assert.equal(status({ pausedUntilMs: at(12) }).kind, 'listening', 'until == now is over');
  });

  it('every node state has a line (no state can fall through)', () => {
    const states: NodeUiState[] = ['off', 'connecting', 'connected', 'offline', 'repair', 'disabled', 'incompatible'];
    for (const state of states) assert.ok(status({ state }).line.length > 0, state);
  });
});

describe('Mate sensors', () => {
  const rows = (over: Partial<SensorRowsInput> = {}) =>
    sensorRows({ state: 'connected', pausedUntilMs: null, nowMs: at(12), quiet: false, input: senses(), speakerPresent: true, rttMs: 14.4, ...over });
  const byId = (r: ReturnType<typeof rows>) => Object.fromEntries(r.map((x) => [x.id, x]));

  it('mic, camera, speaker and link, each with a live indicator', () => {
    const r = rows();
    assert.deepEqual(r.map((x) => x.id), ['mic', 'camera', 'speaker', 'link']);
    assert.deepEqual(byId(r).mic, { id: 'mic', label: 'Микрофон', tone: 'idle', value: 'слушает' });
    assert.deepEqual(byId(r).camera, { id: 'camera', label: 'Камера', tone: 'idle', value: 'ждёт' });
    assert.deepEqual(byId(r).speaker, { id: 'speaker', label: 'Динамик', tone: 'idle', value: 'готов' });
    assert.deepEqual(byId(r).link, { id: 'link', label: 'Связь с ПК', tone: 'on', value: 'на связи · 14 мс' });
  });

  it('the indicators follow the senses: voice, a camera burst, a reply', () => {
    const r = byId(rows({ input: senses({ mic: { gate: true }, camera: { burst: true }, replying: true }) }));
    assert.deepEqual([r.mic!.tone, r.mic!.value], ['on', 'слышу']);
    assert.deepEqual([r.camera!.tone, r.camera!.value], ['on', 'смотрит']);
    assert.deepEqual([r.speaker!.tone, r.speaker!.value], ['on', 'говорит']);
    assert.equal(byId(rows({ input: senses({ camera: { result: 'none' } }) })).camera!.value, 'никого рядом');
  });

  it('a sensor that is off says why: consent, quiet hours, heat, the OS refusing it', () => {
    const r = (over: Parameters<typeof senses>[0]) => byId(rows({ input: senses(over) }));
    assert.equal(r({ mic: { state: 'stopped', why: 'consent' } }).mic!.value, 'нет согласия');
    assert.equal(r({ mic: { state: 'stopped', why: 'quiet_hours' } }).mic!.value, 'тихие часы');
    assert.equal(r({ mic: { state: 'blocked' } }).mic!.tone, 'warn');
    assert.equal(r({ camera: { pause: 'thermal' } }).camera!.tone, 'warn');
    assert.equal(r({ camera: { pause: 'quiet_hours' } }).camera!.value, 'тихие часы');
    assert.equal(r({ camera: { pause: 'blocked' } }).camera!.value, 'недоступна');
    assert.equal(r({ camera: { pause: 'off' } }).camera!.value, 'выключена');
  });

  it('a build without the native part shows «нет в этой сборке», not a fake indicator', () => {
    const r = byId(rows({ input: { ...IDLE_INPUT }, speakerPresent: false }));
    for (const id of ['mic', 'camera', 'speaker']) assert.equal(r[id]!.tone, 'absent', id);
  });

  it('off and paused: every sensor is dark and says which', () => {
    const off = byId(rows({ state: 'off' }));
    assert.deepEqual([off.mic!.tone, off.mic!.value, off.link!.value], ['off', 'выключен', 'выключена']);
    const paused = byId(rows({ pausedUntilMs: at(13) }));
    for (const id of ['mic', 'camera', 'speaker', 'link']) assert.deepEqual([paused[id]!.tone, paused[id]!.value], ['off', 'пауза'], id);
  });

  it('link problems are warnings', () => {
    for (const state of ['offline', 'repair', 'disabled', 'incompatible'] as const) assert.equal(byId(rows({ state })).link!.tone, 'warn', state);
    assert.equal(byId(rows({ state: 'connected', rttMs: null })).link!.value, 'на связи');
  });
});

describe('pause and local quiet hours', () => {
  it('pause is one hour; a saved end is read back only while it is in the future', () => {
    assert.equal(PAUSE_MS, 3_600_000);
    assert.equal(activeUntil(at(13), at(12)), at(13));
    assert.equal(activeUntil(at(12), at(12)), null);
    assert.equal(activeUntil(null, at(12)), null);
    assert.equal(activeUntil(NaN, at(12)), null);
    assert.equal(clockLabel(at(9, 5)), '09:05');
  });

  it('a local window is laid over the PC\'s hours from this minute to its end', () => {
    const now = at(12, 30);
    const cfg = withLocalQuiet({ quiet_hours: '22:00-07:00', other: 1 }, now + LOCAL_QUIET_MS, now);
    assert.equal(cfg.quiet_hours, '12:30-20:30');
    assert.equal(cfg.other, 1, 'the rest of the config is untouched');
    assert.ok(inQuietHours(cfg.quiet_hours, minutes(now)));
    assert.ok(inQuietHours(cfg.quiet_hours, minutes(now + 7 * 3_600_000)));
    assert.ok(!inQuietHours(cfg.quiet_hours, minutes(now + LOCAL_QUIET_MS)), 'half-open: over at the end');
  });

  it('wraps midnight, and works with no PC window at all', () => {
    const now = at(20, 15);
    const cfg = withLocalQuiet({ quiet_hours: '' }, now + LOCAL_QUIET_MS, now);
    assert.equal(cfg.quiet_hours, '20:15-04:15');
    assert.ok(inQuietHours(cfg.quiet_hours, 2 * 60));
    assert.ok(!inQuietHours(cfg.quiet_hours, 5 * 60));
  });

  it('seconds round up to the next minute; the window is never empty or a whole day', () => {
    const now = at(12, 0, 30);
    assert.equal(withLocalQuiet({ quiet_hours: '' }, now + 20_000, now).quiet_hours, '12:00-12:01');
    assert.equal(withLocalQuiet({ quiet_hours: '' }, now + 48 * 3_600_000, now).quiet_hours, '12:00-11:59');
  });

  it('no local window (none, expired, garbled) returns the config as is', () => {
    const cfg = { quiet_hours: '22:00-07:00' };
    assert.equal(withLocalQuiet(cfg, null, at(12)), cfg);
    assert.equal(withLocalQuiet(cfg, at(11), at(12)), cfg);
    assert.equal(withLocalQuiet(cfg, NaN, at(12)), cfg);
  });

  it('the PC\'s window is kept when it already lasts longer than the local one', () => {
    const cfg = { quiet_hours: '22:00-07:00' };
    const now = at(23);
    assert.equal(withLocalQuiet(cfg, now + 3_600_000, now), cfg, '8 h of PC night left ≥ 1 h local');
    const late = at(5);
    assert.equal(withLocalQuiet(cfg, late + LOCAL_QUIET_MS, late).quiet_hours, '05:00-13:00', '2 h left on the PC < 8 h: the local window extends it');
  });

  it('quietNow and quietLine say what is going on', () => {
    assert.equal(quietNow('22:00-07:00', null, at(23)), true);
    assert.equal(quietNow('22:00-07:00', null, at(12)), false);
    assert.equal(quietNow('22:00-07:00', at(15), at(12)), true);
    assert.equal(quietNow('', null, at(12)), false);
    assert.equal(quietLine('22:00-07:00', at(15), at(12)), 'Тихо до 15:00');
    assert.equal(quietLine('22:00-07:00', null, at(23)), 'Сейчас тихие часы (22:00–07:00)');
    assert.equal(quietLine('22:00-07:00', null, at(12)), 'По расписанию ПК: 22:00–07:00');
    assert.equal(quietLine('', null, at(12)), 'Расписание ПК не задано');
    assert.equal(quietLine('08:00-08:00', null, at(12)), 'Расписание ПК не задано');
  });
});
