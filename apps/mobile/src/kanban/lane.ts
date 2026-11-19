/**
 * One screen's board-request lane: at most one `GET /v1/kanban` in flight, newest wins.
 *
 * «Задачи» loads on every focus, on pull-to-refresh and on every board chip. Two rules keep the
 * columns honest:
 *
 *   1. A newer load cancels the older one (`begin()` aborts the previous signal), and the screen
 *      only applies a result whose `isCurrent()` still says yes — a slow answer for the board the
 *      user just left can never overwrite the board they are looking at.
 *   2. `dispose()` (unmount) aborts what is in flight and refuses every later `begin()`; nothing is
 *      sent after the screen is gone.
 *
 * `cancel()` is the blur case: abort the request but keep the lane usable, because the tab comes
 * back. Pure and timer-free, so it is unit-tested instead of only exercised on a device.
 */

export interface LaneTicket {
  readonly signal: AbortSignal;
  /** False once a newer load started, the screen blurred, or the lane was disposed. */
  isCurrent(): boolean;
}

export interface RequestLane {
  /** Cancels the previous request; returns null when the lane is disposed (send nothing). */
  begin(): LaneTicket | null;
  /** Blur: abort the in-flight request; the lane stays usable for the next focus. */
  cancel(): void;
  /** Unmount: abort and go inert. */
  dispose(): void;
  readonly disposed: boolean;
  /** A request is in flight right now. */
  readonly busy: boolean;
}

export function createRequestLane(): RequestLane {
  let ctrl: AbortController | null = null;
  let disposed = false;

  const abortCurrent = () => {
    const old = ctrl;
    ctrl = null;
    old?.abort();
  };

  return {
    get disposed() {
      return disposed;
    },
    get busy() {
      return ctrl !== null && !ctrl.signal.aborted;
    },
    begin() {
      if (disposed) return null;
      abortCurrent();
      const mine = new AbortController();
      ctrl = mine;
      return {
        signal: mine.signal,
        isCurrent: () => !disposed && ctrl === mine && !mine.signal.aborted,
      };
    },
    cancel() {
      abortCurrent();
    },
    dispose() {
      disposed = true;
      abortCurrent();
    },
  };
}
