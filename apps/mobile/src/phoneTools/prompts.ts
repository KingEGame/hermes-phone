/**
 * The questions the agent puts on the phone's screen (MATE-A3): a question with buttons or a text box (`phone_ask`)
 * and a yes/no confirmation (`phone_location`, `phone_open_url`). Pure state + timers; `PhoneToolHost.tsx` draws it.
 *
 * One prompt is on screen at a time, the rest wait their turn — their clocks keep running, so an agent never waits
 * longer than the ttl it asked for. Every prompt ends exactly once: an answer, a dismissal, or the timeout.
 */

export type PromptSpec =
  | { kind: 'ask'; title: string; text: string; options: string[]; freeText: boolean; ttlMs: number }
  | { kind: 'confirm'; title: string; text: string; yes: string; no: string; ttlMs: number };

export type PromptAnswer =
  | { type: 'choice'; value: string }
  | { type: 'text'; value: string }
  | { type: 'yes' }
  | { type: 'no' }
  | { type: 'dismissed' }
  | { type: 'timeout' };

export interface OpenPrompt {
  id: number;
  spec: PromptSpec;
}

export type Schedule = (fn: () => void, ms: number) => () => void;

const defaultSchedule: Schedule = (fn, ms) => {
  const t = setTimeout(fn, ms);
  return () => clearTimeout(t);
};

export class PromptStore {
  private seq = 0;
  private queue: Array<{ open: OpenPrompt; resolve: (a: PromptAnswer) => void; cancel: () => void }> = [];
  private listeners = new Set<() => void>();

  constructor(private readonly schedule: Schedule = defaultSchedule) {}

  /** Show a prompt; resolves with the owner's answer, or `timeout` after `spec.ttlMs`. */
  open(spec: PromptSpec): Promise<PromptAnswer> {
    return new Promise((resolve) => {
      const id = ++this.seq;
      const cancel = this.schedule(() => this.finish(id, { type: 'timeout' }), Math.max(1, spec.ttlMs));
      this.queue.push({ open: { id, spec }, resolve, cancel });
      this.emit();
    });
  }

  /** The prompt on screen, or null. */
  current(): OpenPrompt | null {
    return this.queue[0]?.open ?? null;
  }

  size(): number {
    return this.queue.length;
  }

  answer(id: number, a: PromptAnswer): boolean {
    return this.finish(id, a);
  }

  /** Every open prompt ends as dismissed (the app locks, the PC goes away…). */
  dismissAll(): void {
    for (const e of [...this.queue]) this.finish(e.open.id, { type: 'dismissed' });
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  private finish(id: number, a: PromptAnswer): boolean {
    const at = this.queue.findIndex((e) => e.open.id === id);
    if (at < 0) return false;
    const [e] = this.queue.splice(at, 1);
    e.cancel();
    e.resolve(a);
    this.emit();
    return true;
  }

  private emit(): void {
    for (const l of [...this.listeners]) l();
  }
}
