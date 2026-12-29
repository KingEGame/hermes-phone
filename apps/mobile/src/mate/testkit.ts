import type { LlmEngine, CompleteRequest, CompleteResult, EngineState } from './llm';
import type { PcPort } from './dispatch';

/** A PC that can be switched off, fail in chosen ways and remembers everything it was given. */
export class FakePc implements PcPort {
  up = true;
  texts: { text: string; id: string }[] = [];
  cards: { title: string; body: string; id: string }[] = [];
  /** Throw this (once per call) while set. */
  failWith: unknown = null;
  online(): boolean {
    return this.up;
  }
  async sendText(text: string, id: string): Promise<void> {
    if (this.failWith) throw this.failWith;
    this.texts.push({ text, id });
  }
  async createCard(title: string, body: string, id: string): Promise<void> {
    if (this.failWith) throw this.failWith;
    this.cards.push({ title, body, id });
  }
}

/** A model that prints what the test scripted, token by token, and records the prompts it saw. */
export class ScriptedEngine implements LlmEngine {
  st: EngineState = 'ready';
  outputs: (string | Error)[] = [];
  seen: CompleteRequest[] = [];
  delayMs = 0;
  state(): EngineState {
    return this.st;
  }
  async load(): Promise<void> {
    this.st = 'ready';
  }
  async unload(): Promise<void> {
    this.st = 'unloaded';
  }
  async complete(req: CompleteRequest): Promise<CompleteResult> {
    this.seen.push(req);
    const next = this.outputs.shift();
    if (this.delayMs) {
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(resolve, this.delayMs);
        req.signal?.addEventListener('abort', () => {
          clearTimeout(t);
          reject(new Error('aborted'));
        });
      });
    }
    if (next instanceof Error) throw next;
    const text = next ?? '{"route":"reply","say":"Хорошо."}';
    // stream in 5-character pieces, like a model would
    for (let i = 5; i < text.length + 5; i += 5) req.onText?.(text.slice(0, i));
    return { text, ms: 1200, promptTokens: 200, cachedTokens: 150 };
  }
}

