/**
 * Carrying a routing decision out: a task for the PC goes there as TEXT (a chat message, or a triage card on the
 * board), a spoken answer goes nowhere. Nothing is sent without a link — it waits in the {@link MateOutbox}, which is
 * written BEFORE any send, so an app kill in the middle repeats the item (idempotent by its id) instead of losing it.
 *
 * "In the PC's session only text": no audio, no raw conversation — only what the router extracted.
 */
import { MateOutbox, itemFromRoute, type Delivery, type FlushReport, type OutboxItem } from './outbox';
import { shorten } from './router';
import type { Route } from './types';

/** The two doors into the PC. Bound to the bridge client in `pcPort.ts`; faked in tests. */
export interface PcPort {
  /** The link is up right now (a request has a chance). */
  online(): boolean;
  /** One message into the PC's "Mate (phone)" chat. `id` makes a repeat harmless (`clientMessageId`). */
  sendText(text: string, id: string): Promise<void>;
  /** A triage card on the active board (the specifier agent rewrites it into a proper card). */
  createCard(title: string, body: string, id: string): Promise<void>;
}

export type DispatchOutcome = 'none' | 'sent' | 'queued' | 'duplicate' | 'rejected';

export interface DispatchResult {
  /** What Mate says out loud about it. */
  spoken: string;
  outcome: DispatchOutcome;
  /** Older queued items that went out (or were refused) together with this one — Mate may mention them. */
  flushed?: FlushReport;
  /** Id of the outbox item made for this turn. */
  itemId?: string;
}

/** The text the PC agent reads. Says WHO is asking and WHAT kind of request it is. */
export function pcMessage(item: Pick<OutboxItem, 'kind' | 'text' | 'tool'>): string {
  switch (item.kind) {
    case 'pc_tool':
      return `Mate с телефона просит запустить инструмент ${item.tool ?? ''}: ${item.text}`.replace(/\s+:/, ':');
    case 'remember':
      return `Mate с телефона: владелец просит запомнить (brain, заметка о владельце): ${item.text}`;
    default:
      return `Задача от Mate с телефона (владелец сказал голосом): ${item.text}`;
  }
}

export function cardFor(item: Pick<OutboxItem, 'text'>): { title: string; body: string } {
  return { title: shorten(item.text, 70), body: `${item.text}\n\n— поручено голосом через Mate на телефоне.` };
}

/** 4xx about the request itself = the PC will never take it; everything else (no link, 5xx, 401, busy) = try later. */
export function classifyError(err: unknown): Delivery {
  const status = (err as { status?: unknown } | null)?.status;
  if (typeof status === 'number' && [400, 404, 413, 422].includes(status)) return 'rejected';
  return 'retry';
}

export function deliverWith(port: PcPort): (item: OutboxItem) => Promise<Delivery> {
  return async (item) => {
    if (!port.online()) return 'retry';
    try {
      if (item.kind === 'pc_task' && item.board) {
        const { title, body } = cardFor(item);
        await port.createCard(title, body, item.id);
      } else {
        await port.sendText(pcMessage(item), item.id);
      }
      return 'sent';
    } catch (err) {
      return classifyError(err);
    }
  };
}

const WHAT: Record<string, string> = { pc_task: 'Передам', pc_tool: 'Передам', remember: 'Запомню' };

export const queuedSay = (item: Pick<OutboxItem, 'kind' | 'text'>): string =>
  `Связи с ПК нет. ${WHAT[item.kind] ?? 'Передам'}, как только она появится: ${shorten(item.text, 60)}`;

export const rejectedSay = (item: Pick<OutboxItem, 'text'>): string => `ПК не принял это: ${shorten(item.text, 60)}`;

export interface DispatchDeps {
  port: PcPort;
  outbox: MateOutbox;
  newId: () => string;
  now: () => number;
}

export async function dispatchRoute(route: Route, deps: DispatchDeps): Promise<DispatchResult> {
  const item = itemFromRoute(route, deps.newId(), deps.now());
  if (!item) return { spoken: route.say, outcome: 'none' };

  const added = await deps.outbox.add(item);
  if (added.duplicate) return { spoken: 'Это уже в очереди.', outcome: 'duplicate' };

  if (!deps.port.online()) return { spoken: queuedSay(item), outcome: 'queued', itemId: item.id };
  const report = await deps.outbox.flush(deliverWith(deps.port));
  if (report.sent.some((i) => i.id === item.id)) return { spoken: route.say, outcome: 'sent', flushed: report, itemId: item.id };
  if (report.rejected.some((i) => i.id === item.id)) return { spoken: rejectedSay(item), outcome: 'rejected', flushed: report, itemId: item.id };
  return { spoken: queuedSay(item), outcome: 'queued', flushed: report, itemId: item.id };
}

/** What Mate says when a later flush (the link came back) delivered or refused the queued items. */
export function flushSay(sent: readonly OutboxItem[], rejected: readonly OutboxItem[]): string | null {
  const parts: string[] = [];
  if (sent.length === 1) parts.push(`Передал на ПК: ${shorten(sent[0].text, 60)}`);
  else if (sent.length > 1) parts.push(`Связь появилась, передал на ПК: ${sent.length}.`);
  if (rejected.length) parts.push(`ПК не принял: ${rejected.length}.`);
  return parts.length ? parts.join(' ') : null;
}
