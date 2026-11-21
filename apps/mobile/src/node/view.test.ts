import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { EMPTY_CARDS, MAX_ASKS, MAX_TOASTS, TOAST_MS, STATE_LABEL, ago, reduceCards, stateHint, statusSummary, uiState } from './view';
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
