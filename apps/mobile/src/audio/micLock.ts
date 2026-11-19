/**
 * One microphone, several owners. Android hands the mic to whoever asks; two askers in this app
 * (dictation / a dialogue in the chat, and the wake-word listener at the root) would fight over it —
 * a recognizer that is cancelled silently is much harder to notice than one that never started.
 *
 * A holder is counted, not named: nesting (a dialogue that also dictates) is safe, and a release is
 * idempotent so an unmount racing an effect cleanup cannot leave the mic locked forever.
 */

let holders = 0;

/** Take the mic; call the returned function when done (safe to call twice). */
export function holdMic(): () => void {
  holders += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    holders = Math.max(0, holders - 1);
  };
}

/** True when someone else already holds the mic — the wake word waits instead of interrupting. */
export function micBusy(): boolean {
  return holders > 0;
}
