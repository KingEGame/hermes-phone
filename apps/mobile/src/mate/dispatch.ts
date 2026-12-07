/**
 * Carrying a routing decision out: a task for the PC goes there as TEXT (a chat message, or a triage card on the
 * board), a spoken answer goes nowhere. Nothing is sent without a link — it waits in the {@link MateOutbox}, which is
 * written BEFORE any send, so an app kill in the middle repeats the item (idempotent by its id) instead of losing it.
 *
 * "In the PC's session only text": no audio, no raw conversation — only what the router extracted.
 */
import { MateOutbox, itemFromRoute, type Delivery, type FlushReport, type OutboxItem, type StopReason } from './outbox';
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
  /** Stale or overflowed items dropped while queueing this turn (never sent; Mate says so). */
  dropped?: OutboxItem[];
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

/**
 * What the PC's answer means for the item: no answer at all = the link is down (try on the next link); 401/403 = the
 * phone must be paired again (waits for it); 409/429/5xx = the PC asks to wait (counted, backed off); 4xx about the
 * request itself = the PC will never take it.
 */
export function classifyError(err: unknown): Delivery {
  const status = (err as { status?: unknown } | null)?.status;
  if (typeof status !== 'number') return 'retry';
  if ([400, 404, 413, 422].includes(status)) return 'rejected';
  if (status === 401 || status === 403) return 'pairing';
  if (status === 409 || status === 429 || status >= 500) return 'backoff';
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

/** The PC is up but refuses this phone: the owner has to pair it again, and only then does anything go out. */
export const pairingSay = (item: Pick<OutboxItem, 'kind' | 'text'>): string =>
  `ПК не пускает телефон: нужна перепривязка. ${WHAT[item.kind] ?? 'Передам'} после неё: ${shorten(item.text, 60)}`;

/** The PC answered with an error: it is not the owner's link, and the item waits its backoff. */
export const backoffSay = (item: Pick<OutboxItem, 'kind' | 'text'>): string =>
  `ПК отвечает с ошибкой. ${WHAT[item.kind] ?? 'Передам'} позже: ${shorten(item.text, 60)}`;

export const rejectedSay = (item: Pick<OutboxItem, 'text'>): string => `ПК не принял это: ${shorten(item.text, 60)}`;

/** What Mate says about an item it queued, by the reason the queue stopped. */
export const waitingSay = (item: Pick<OutboxItem, 'kind' | 'text'>, reason: StopReason | undefined): string => {
  if (reason === 'pairing') return pairingSay(item);
  if (reason === 'backoff') return backoffSay(item);
  return queuedSay(item);
};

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
  const dropped = [...added.dropped];
  if (added.duplicate) return { spoken: 'Это уже в очереди.', outcome: 'duplicate', dropped };

  if (!deps.port.online()) return { spoken: queuedSay(item), outcome: 'queued', itemId: item.id, dropped };
  const report = await deps.outbox.flush(deliverWith(deps.port));
  dropped.push(...report.dropped);
  const common = { flushed: report, itemId: item.id, dropped };
  if (report.sent.some((i) => i.id === item.id)) return { spoken: route.say, outcome: 'sent', ...common };
  if (report.rejected.some((i) => i.id === item.id)) return { spoken: rejectedSay(item), outcome: 'rejected', ...common };
  return { spoken: waitingSay(item, report.stop?.reason), outcome: 'queued', ...common };
}

/**
 * What Mate says about a flush: what went out, what the PC refused, what was dropped unsent, and — when the queue
 * stopped on the PC's answer — the real reason. A link that is simply gone is not said here (the caller already
 * spoke it, or the next link brings the queue back).
 */
export function flushSay(
  sent: readonly OutboxItem[],
  rejected: readonly OutboxItem[],
  dropped: readonly OutboxItem[] = [],
  stop?: { reason: StopReason; item: OutboxItem },
): string | null {
  const parts: string[] = [];
  if (sent.length === 1) parts.push(`Передал на ПК: ${shorten(sent[0].text, 60)}`);
  else if (sent.length > 1) parts.push(`Связь появилась, передал на ПК: ${sent.length}.`);
  if (rejected.length) parts.push(`ПК не принял: ${rejected.length}.`);
  if (dropped.length === 1) parts.push(`Сброшено из очереди без передачи на ПК: ${shorten(dropped[0].text, 60)}.`);
  else if (dropped.length > 1) parts.push(`Сброшено из очереди без передачи на ПК: ${dropped.length}.`);
  if (stop?.reason === 'pairing') parts.push(pairingSay(stop.item));
  if (stop?.reason === 'backoff') parts.push(backoffSay(stop.item));
  return parts.length ? parts.join(' ') : null;
}
