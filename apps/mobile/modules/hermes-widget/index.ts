import { requireOptionalNativeModule } from 'expo';

/**
 * The home-screen widget's app side: push the picture the app already has while it is open, and
 * help the user put the widget on a launcher.
 *
 * Rendered natively (`modules/hermes-widget/android`), so this wrapper stays a thin bridge: the
 * wording lives in `src/widget/status.ts` (pinned to the native strings by its test), and a missing
 * native module (tests, iOS, Expo Go) turns every call into a no-op.
 */
export interface WidgetState {
  /** Sessions the PC holds a turn for right now. */
  working: number;
  /** Epoch ms of the last activity seen on the PC; 0 when nothing was seen yet. */
  lastAt: number;
  /** Is the bridge socket up right now. */
  connected: boolean;
  /** Has a status snapshot arrived for this connection (otherwise the count is unknown). */
  known: boolean;
  /** The PC in use — the widget's small header. */
  pcName: string;
}

interface NativeHermesWidget {
  setState(working: number, lastAt: number, connected: boolean, known: boolean, pcName: string): void;
  refresh(): void;
  hasWidgets(): boolean;
  requestPin(): boolean;
}

const native = requireOptionalNativeModule<NativeHermesWidget>('HermesWidget');

export const HermesWidget = {
  available: native != null,
  /**
   * Store the state and redraw every instance. The background service pushes the same picture from
   * its own socket while the app is closed, so both writers derive from the PC's `status.snapshot`.
   */
  setState(state: WidgetState): void {
    native?.setState(state.working, state.lastAt, state.connected, state.known, state.pcName);
  },
  /** Redraw from the stored state (the app came back to the foreground: relative times are stale). */
  refresh(): void {
    native?.refresh();
  },
  /** Is an instance on a launcher right now. */
  hasWidgets(): boolean {
    return native?.hasWidgets() ?? false;
  },
  /**
   * Ask the launcher to pin a new instance. False when the launcher cannot do it (old OS, or a
   * launcher without the request-pin API) — the screen then tells the user how to add it by hand.
   */
  requestPin(): boolean {
    return native?.requestPin() ?? false;
  },
};
