/**
 * One microphone, several owners. Android hands the mic to whoever asks; two askers in this app
 * (dictation / a dialogue in the chat, and the wake-word listener at the root) would fight over it —
 * a recognizer that is cancelled silently is much harder to notice than one that never started.
 *
 * A holder is counted, not named: nesting (a dialogue that also dictates) is safe, and a release is
 * idempotent so an unmount racing an effect cleanup cannot leave the mic locked forever.
 *
 * The Mate node's desk microphone (MP-N15) is the third party. It is NOT a holder — it would yield to itself — it is
 * a flag: while it listens, the app's own wake listener stays off (`nodeMicOn()`), and when a real holder comes
 * (the owner dictates into a chat) the node yields (`subscribeMic`).
 */

let holders = 0;
let nodeMic = false;
const listeners = new Set<() => void>();

function notify(): void {
  for (const fn of [...listeners]) {
    try {
      fn();
    } catch {
      /* one bad subscriber must not break the mic */
    }
  }
}

/** Take the mic; call the returned function when done (safe to call twice). */
export function holdMic(): () => void {
  holders += 1;
  notify();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    holders = Math.max(0, holders - 1);
    notify();
  };
}

/** True when someone else already holds the mic — the wake word waits instead of interrupting. */
export function micBusy(): boolean {
  return holders > 0;
}

/** The node's desk microphone is open (`audio.hb state: "listening"`): the app's own wake listener must stay off. */
export function setNodeMic(on: boolean): void {
  if (nodeMic === on) return;
  nodeMic = on;
  notify();
}

export function nodeMicOn(): boolean {
  return nodeMic;
}

/** Called after every change of `micBusy()` or `nodeMicOn()`; returns the unsubscribe function. */
export function subscribeMic(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}
