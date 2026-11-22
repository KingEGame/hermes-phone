/**
 * Pure helpers behind the Settings "Mate node" card and the in-app message cards (no React, no native).
 */
import type { LinkInfo, NotifyEvent } from './events';
import type { StatusPayload } from './protocol';

export type NodeUiState = 'off' | 'connecting' | 'connected' | 'offline' | 'repair' | 'disabled' | 'incompatible';

/** connected / PC offline / re-pair — plus the in-between states. */
export function uiState(enabled: boolean, link: LinkInfo | null): NodeUiState {
  if (!enabled || !link || link.kind === 'stopped') return 'off';
  switch (link.kind) {
    case 'live':
      return 'connected';
    case 'offline':
      return 'offline';
    case 'repair':
      return 'repair';
    case 'disabled':
      return 'disabled';
    case 'incompatible':
      return 'incompatible';
    default:
      return 'connecting';
  }
}

export const STATE_LABEL: Record<NodeUiState, string> = {
  off: 'Off',
  connecting: 'Connecting…',
  connected: 'Connected',
  offline: 'PC offline',
  repair: 'Re-pair needed',
  disabled: 'Switched off on the PC',
  incompatible: 'Update the app',
};

export function stateHint(state: NodeUiState, link: LinkInfo | null): string | null {
  switch (state) {
    case 'repair':
      if (link?.reason === 'revoked') return 'This phone was disconnected on the PC. Pair it again.';
      if (link?.reason === 'no_token') return 'This phone is not paired with a PC.';
      return 'The PC no longer accepts this phone’s token. Pair it again.';
    case 'offline':
      return 'Nothing heard from the PC for two minutes. The face shows a calm idle until it answers.';
    case 'disabled':
      return 'nodes.<name>.enabled is false in the PC’s config.yaml.';
    case 'incompatible':
      return 'The PC speaks a newer node protocol than this app.';
    default:
      return null;
  }
}

export function ago(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 5) return 'just now';
  if (s < 90) return `${s} s ago`;
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  return `${Math.round(s / 3600)} h ago`;
}

/** One line: "78 % · charging · 33.4 °C · Wi-Fi · 12 s ago". */
export function statusSummary(p: StatusPayload, ageMs: number): string {
  const parts = [`${Math.round(p.battery.pct)} %`, p.battery.charging ? 'charging' : 'on battery'];
  if (p.battery.temp_c != null) parts.push(`${p.battery.temp_c} °C`);
  if (p.net?.type) parts.push(p.net.type === 'wifi' ? 'Wi-Fi' : p.net.type);
  if (p.device?.thermal_status && p.device.thermal_status !== 'none') parts.push(`thermal: ${p.device.thermal_status}`);
  parts.push(ago(ageMs));
  return parts.join(' · ');
}

// ── in-app cards ────────────────────────────────────────────────────────
export interface Toast {
  id: string;
  text: string;
  urgent: boolean;
  /** Local ms. */
  until: number;
}

export interface AskCard {
  questionId: string;
  text: string;
  options: string[];
  urgent: boolean;
  until: number;
}

export interface CardState {
  toasts: Toast[];
  asks: AskCard[];
}

export const EMPTY_CARDS: CardState = { toasts: [], asks: [] };
export const TOAST_MS = 8_000;
export const MAX_TOASTS = 3;
export const MAX_ASKS = 10;

export type CardAction = NotifyEvent | { type: 'dismiss_toast'; id: string } | { type: 'prune'; now: number } | { type: 'reset' };

export function reduceCards(state: CardState, a: CardAction, now: number): CardState {
  switch (a.type) {
    case 'tell': {
      // A toast fades by itself (TOAST_MS) or at the message's own expiry, whichever is first.
      const until = Math.min(now + TOAST_MS, a.localExpiresMs);
      if (until <= now) return state;
      const toasts = [...state.toasts.filter((t) => t.id !== a.id), { id: a.id, text: a.text, urgent: a.urgent, until }];
      return { ...state, toasts: toasts.slice(-MAX_TOASTS) };
    }
    case 'ask': {
      if (a.localExpiresMs <= now) return state;
      const card: AskCard = { questionId: a.questionId, text: a.text, options: a.options, urgent: a.urgent, until: a.localExpiresMs };
      // The same question again (re-sent on reconnect) updates its card in place.
      const i = state.asks.findIndex((c) => c.questionId === a.questionId);
      const asks = i >= 0 ? state.asks.map((c, j) => (j === i ? card : c)) : [...state.asks, card];
      return { ...state, asks: asks.slice(-MAX_ASKS) };
    }
    case 'ask_close':
      return state.asks.some((c) => c.questionId === a.questionId) ? { ...state, asks: state.asks.filter((c) => c.questionId !== a.questionId) } : state;
    case 'dismiss_toast':
      return { ...state, toasts: state.toasts.filter((t) => t.id !== a.id) };
    case 'prune': {
      const toasts = state.toasts.filter((t) => t.until > a.now);
      const asks = state.asks.filter((c) => c.until > a.now);
      return toasts.length === state.toasts.length && asks.length === state.asks.length ? state : { toasts, asks };
    }
    case 'reset':
      return EMPTY_CARDS;
    default:
      return state;
  }
}

/** The notification key for a message: asks are keyed by question (a re-send replaces the card), tells by frame id. */
export const notifyKey = (e: { type: 'tell'; id: string } | { type: 'ask'; questionId: string }): string => (e.type === 'ask' ? e.questionId : e.id);

/** Title of a card/notification: urgency is the only styling Mate asks for. */
export const cardTitle = (urgent: boolean): string => (urgent ? 'Mate — urgent' : 'Mate');
