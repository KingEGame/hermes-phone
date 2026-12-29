/**
 * Home's PC widgets — `GET /v1/cron` + `GET /v1/kanban` behind a 30 s TTL.
 *
 * The dashboard's other blocks ride the socket; these two are the only reads Home makes for itself,
 * so the request budget is the whole design:
 *
 *   - `dueSections()` (see `home.ts`) decides per section whether a focus needs a read at all:
 *     zero requests while both answers are fresh, one when only one expired, two on a cold start.
 *     That is the "≤2 requests per focus" rule, pinned by unit tests instead of a device.
 *   - Each section is one `createRequestLane()`: a newer read aborts the older one, blur cancels,
 *     unmount disposes — nothing is sent for a screen that is gone.
 *   - A failed section keeps whatever was on screen, records the reason for the log, and does NOT
 *     stamp the read: the next focus retries instead of hiding the section behind a TTL it never
 *     paid for. One section failing never touches the other.
 *
 * A stamp is per client: switching PCs resets both, so Home can never show one PC's scheduler
 * under another PC's name.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useFocusEffect } from '@react-navigation/native';
import { isBridgeError, type BridgeClient } from '../bridge/client';
import { describeError } from '../bridge/errors';
import type { CronJob, KanbanTask } from '../bridge/types';
import { createRequestLane, type RequestLane } from '../kanban/lane';
import { dueSections, type WidgetStamps } from './home';

/** A cancelled read is not a failure: the screen asked for it to stop. */
const wasCancelled = (err: unknown) => isBridgeError(err) && err.code === 'ABORTED';

export interface HomeWidgets {
  /** Raw `GET /v1/cron` items — run them through `upcomingJobs()` before rendering. */
  jobs: CronJob[];
  /** Raw `GET /v1/kanban` items — run them through `activeCards()` before rendering. */
  cards: KanbanTask[];
  /** Board those cards came from: `TaskDetail` is addressed by board slug + task id. */
  board: string | null;
  /** Why the section's last read failed; null once it succeeds. Log-only, never a placeholder. */
  cronError: string | null;
  kanbanError: string | null;
  /** Pull-to-refresh: re-read both sections regardless of their TTL. */
  refresh: () => Promise<void>;
}

interface Lanes {
  cron: RequestLane;
  kanban: RequestLane;
}

/**
 * @param client the paired bridge client (its `baseUrl` identifies the PC)
 * @param enabled false while the PC is unreachable — no reads, the sections are hidden anyway
 */
export function useHomeWidgets(
  client: BridgeClient,
  { enabled, pcName = null }: { enabled: boolean; pcName?: string | null },
): HomeWidgets {
  const [jobs, setJobs] = useState<CronJob[]>([]);
  const [cards, setCards] = useState<KanbanTask[]>([]);
  /** Board the cards were read from — the detail screen is addressed by slug. */
  const [board, setBoard] = useState<string | null>(null);
  const [cronError, setCronError] = useState<string | null>(null);
  const [kanbanError, setKanbanError] = useState<string | null>(null);

  // Same pattern as the board screen: one lane per section, created once, disposed on unmount.
  const lanesRef = useRef<Lanes | null>(null);
  if (!lanesRef.current) lanesRef.current = { cron: createRequestLane(), kanban: createRequestLane() };
  const lanes = lanesRef.current;

  /** Last successful read per section; a ref so effects read it without re-subscribing. */
  const stamps = useRef<WidgetStamps>({ cron: null, kanban: null });
  /** The PC those stamps belong to — a different `baseUrl` makes them worthless. */
  const loadedFor = useRef<string | null>(null);

  const loadCron = useCallback(async () => {
    const ticket = lanes.cron.begin();
    if (!ticket) return; // unmounted — send nothing
    try {
      const page = await client.cron(ticket.signal);
      if (!ticket.isCurrent()) return; // a newer read already answered
      stamps.current.cron = Date.now();
      setJobs(page.items);
      setCronError(null);
    } catch (err) {
      if (!ticket.isCurrent() || wasCancelled(err)) return;
      // Keep the last good list; the section simply stays as it was.
      console.warn('[home] cron widget failed', err);
      setCronError(describeError(err, pcName));
    }
  }, [client, lanes, pcName]);

  const loadKanban = useCallback(async () => {
    const ticket = lanes.kanban.begin();
    if (!ticket) return;
    try {
      const page = await client.kanban({ signal: ticket.signal });
      if (!ticket.isCurrent()) return;
      stamps.current.kanban = Date.now();
      setCards(page.items);
      setBoard(page.board);
      setKanbanError(null);
    } catch (err) {
      if (!ticket.isCurrent() || wasCancelled(err)) return;
      console.warn('[home] kanban widget failed', err);
      setKanbanError(describeError(err, pcName));
    }
  }, [client, lanes, pcName]);

  /** Read only the sections whose TTL ran out — 0, 1 or 2 requests, never more. */
  const loadDue = useCallback(() => {
    // Another PC: its scheduler and board are not this PC's. Drop both lists before the new read
    // so one PC's jobs can never render under the other PC's name (a failed read would otherwise
    // leave them on screen), and force both sections — the switch is not a refresh.
    if (loadedFor.current !== client.baseUrl) {
      loadedFor.current = client.baseUrl;
      stamps.current = { cron: null, kanban: null };
      setJobs([]);
      setCards([]);
      setBoard(null);
      setCronError(null);
      setKanbanError(null);
    }
    const due = dueSections(stamps.current, Date.now());
    const sent: Promise<void>[] = [];
    if (due.cron) sent.push(loadCron());
    if (due.kanban) sent.push(loadKanban());
    return Promise.all(sent);
  }, [client.baseUrl, loadCron, loadKanban]);

  const refresh = useCallback(async () => {
    if (!enabled) return; // the PC is unreachable — a pull-to-refresh has nothing to ask
    stamps.current = { cron: null, kanban: null };
    await loadDue();
  }, [enabled, loadDue]);

  // Focus is the refresh trigger (first open and every return to the tab); blur drops in-flight
  // reads, because their answer is no longer wanted.
  useFocusEffect(
    useCallback(() => {
      if (enabled) void loadDue();
      return () => {
        lanes.cron.cancel();
        lanes.kanban.cancel();
      };
    }, [enabled, lanes, loadDue]),
  );

  // Leaving the screen for good: abort and never send again.
  useEffect(
    () => () => {
      lanes.cron.dispose();
      lanes.kanban.dispose();
    },
    [lanes],
  );

  return { jobs, cards, board, cronError, kanbanError, refresh };
}
