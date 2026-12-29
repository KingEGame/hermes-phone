/**
 * One turn of the phone's own Mate: prompt → local model → validated decision → (maybe) the PC → words for TTS.
 * No React, no native — the model, the PC and the speaker are injected, so the whole decision path is unit-tested
 * with a scripted model and a fake PC.
 *
 *   utterance ──buildMessages──▶ engine.complete (JSON, streamed) ──parseRoute──▶ Route
 *        reply            → speak the sentences as they are written (first one early)
 *        pc_task/tool/rem → outbox → PC (text) | queued while offline → speak the outcome
 *
 * Turns are serialized: the model is one native context, and "second utterance while thinking" must wait, not race.
 */
import { dispatchRoute, deliverWith, flushSay, type DispatchOutcome, type PcPort } from './dispatch';
import { buildMessages } from './context';
import { ENGINE_PARAMS, TURN_TIMEOUT_MS, type LlmEngine } from './llm';
import { MateOutbox } from './outbox';
import { FALLBACK_SAY, ROUTE_SCHEMA, SayStreamer, parseRoute } from './router';
import type { MemoryFact, PcState, Route, Turn } from './types';

export type TurnError = 'no_model' | 'engine' | 'timeout' | 'empty';

export interface TurnResult {
  route: Route | null;
  /** Everything Mate said for this turn, joined (also what is shown on screen). */
  spoken: string;
  outcome: DispatchOutcome;
  /** Model wall time, ms (0 when the model did not run). */
  ms: number;
  promptTokens?: number;
  cachedTokens?: number;
  /** Router repairs, for logs. */
  fixes: string[];
  error?: TurnError;
}

export interface BrainDeps {
  engine: LlmEngine;
  port: PcPort;
  outbox: MateOutbox;
  /** Called for every piece of text to say aloud, in order. Never for text the owner typed themselves. */
  speak?: (text: string) => void;
  pcState?: () => PcState;
  now?: () => number;
  newId?: () => string;
  turnTimeoutMs?: number;
}

export const HISTORY_CAP = 40;

export const ERROR_SAY: Record<TurnError, string> = {
  no_model: 'Локальная модель ещё не загружена. Скачайте её с ПК в настройках Mate.',
  engine: 'Не получилось подумать. Повторите, пожалуйста.',
  timeout: 'Думаю слишком долго, телефон, наверное, греется. Повторите чуть позже.',
  empty: '',
};

let idSeq = 0;
const defaultId = (): string => `mate_${Date.now().toString(36)}_${(idSeq++).toString(36)}_${Math.random().toString(36).slice(2, 8)}`;

export class MateBrain {
  private facts: MemoryFact[] = [];
  private turns: Turn[] = [];
  private chain: Promise<unknown> = Promise.resolve();
  private readonly now: () => number;
  private readonly newId: () => string;

  constructor(private readonly deps: BrainDeps) {
    this.now = deps.now ?? Date.now;
    this.newId = deps.newId ?? defaultId;
  }

  setFacts(facts: readonly MemoryFact[]): void {
    this.facts = [...facts];
  }

  history(): readonly Turn[] {
    return this.turns;
  }

  /** Forget the talk (a new conversation); the facts stay. */
  reset(): void {
    this.turns = [];
  }

  private say(text: string, parts: string[]): void {
    const t = text.trim();
    if (!t) return;
    parts.push(t);
    this.deps.speak?.(t);
  }

  /** One utterance in, one result out. Concurrent calls queue. */
  turn(utterance: string): Promise<TurnResult> {
    const run = this.chain.then(() => this.run(utterance));
    this.chain = run.catch(() => undefined);
    return run;
  }

  private async run(utterance: string): Promise<TurnResult> {
    const text = utterance.trim();
    const empty: TurnResult = { route: null, spoken: '', outcome: 'none', ms: 0, fixes: [] };
    if (!text) return { ...empty, error: 'empty' };

    const parts: string[] = [];
    if (this.deps.engine.state() !== 'ready') {
      this.say(ERROR_SAY.no_model, parts);
      return { ...empty, spoken: parts.join(' '), error: 'no_model' };
    }

    const { messages } = buildMessages({
      facts: this.facts,
      history: this.turns,
      pc: this.deps.pcState?.() ?? { online: this.deps.port.online() },
      utterance: text,
      now: new Date(this.now()),
    });

    const streamer = new SayStreamer();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.deps.turnTimeoutMs ?? TURN_TIMEOUT_MS);
    let result;
    try {
      result = await this.deps.engine.complete({
        messages,
        schema: ROUTE_SCHEMA,
        maxTokens: ENGINE_PARAMS.maxTokens,
        temperature: ENGINE_PARAMS.temperature,
        signal: ctrl.signal,
        onText: (acc) => {
          for (const sentence of streamer.push(acc)) this.say(sentence, parts);
        },
      });
    } catch (err) {
      const timedOut = ctrl.signal.aborted;
      const error: TurnError = timedOut ? 'timeout' : 'engine';
      // Whatever was already said stays said; the owner hears the apology after it.
      this.say(ERROR_SAY[error], parts);
      void err;
      return { ...empty, spoken: parts.join(' '), error };
    } finally {
      clearTimeout(timer);
    }

    const parsed = parseRoute(result.text);
    const route = parsed.route;
    let outcome: DispatchOutcome = 'none';
    let flushed;
    if (route.route === 'reply') {
      this.say(streamer.rest(route.say), parts);
    } else {
      const d = await dispatchRoute(route, { port: this.deps.port, outbox: this.deps.outbox, newId: this.newId, now: this.now });
      outcome = d.outcome;
      flushed = d.flushed;
      this.say(d.spoken, parts);
      if (flushed) {
        const more = flushSay(
          flushed.sent.filter((i) => i.id !== d.itemId),
          flushed.rejected.filter((i) => i.id !== d.itemId),
        );
        if (more) this.say(more, parts);
      }
    }

    const at = this.now();
    this.turns.push({ role: 'user', text, at });
    this.turns.push({ role: 'assistant', text: parts.join(' ') || FALLBACK_SAY, at });
    if (this.turns.length > HISTORY_CAP) this.turns.splice(0, this.turns.length - HISTORY_CAP);

    return {
      route,
      spoken: parts.join(' '),
      outcome,
      ms: result.ms,
      promptTokens: result.promptTokens,
      cachedTokens: result.cachedTokens,
      fixes: parsed.fixes,
    };
  }

  /**
   * The PC finished something the owner asked for: remember it as part of the talk (so "а что с тем билдом?" has an
   * answer on the phone) without running the model. The next prompt merges it into the assistant's last line.
   */
  notePcResult(text: string): void {
    const t = text.trim();
    if (!t) return;
    this.turns.push({ role: 'assistant', text: t, at: this.now() });
    if (this.turns.length > HISTORY_CAP) this.turns.splice(0, this.turns.length - HISTORY_CAP);
  }

  /**
   * The link came back: send what waited and say so. Safe to call on every "online" edge — an empty queue is a no-op,
   * concurrent calls share one run.
   */
  async flushOutbox(): Promise<{ sent: number; rejected: number; left: number }> {
    if (!this.deps.port.online()) return { sent: 0, rejected: 0, left: await this.deps.outbox.size() };
    const report = await this.deps.outbox.flush(deliverWith(this.deps.port));
    const line = flushSay(report.sent, report.rejected);
    if (line) this.say(line, []);
    return { sent: report.sent.length, rejected: report.rejected.length, left: report.left };
  }
}
