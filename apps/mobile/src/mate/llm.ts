/**
 * The seam between the brain and llama.cpp. Pure types and the parameters measured in the spike; the real engine
 * (`llm.device.ts`, `llama.rn`) and the tests' scripted one both implement {@link LlmEngine}.
 */
import type { ChatMessage } from './types';
import { MAX_ANSWER_TOKENS, N_CTX } from './context';

export type EngineState = 'unloaded' | 'loading' | 'ready' | 'error';

export interface CompleteRequest {
  messages: ChatMessage[];
  /** JSON schema the output is constrained to (llama.cpp turns it into a grammar). */
  schema: object;
  maxTokens: number;
  temperature: number;
  /** Called with the whole text written so far, as it grows (streaming). */
  onText?: (acc: string) => void;
  /** Aborting stops generation; the promise rejects with an `AbortError`. */
  signal?: AbortSignal;
}

export interface CompleteResult {
  text: string;
  promptTokens?: number;
  outputTokens?: number;
  /** Prompt tokens that were already in the KV cache (the stable prefix). */
  cachedTokens?: number;
  /** Wall time of the whole completion. */
  ms: number;
}

export interface LlmEngine {
  state(): EngineState;
  /** Load the GGUF at `modelPath` (a `file://` URI or a path). Safe to call twice. */
  load(modelPath: string): Promise<void>;
  complete(req: CompleteRequest): Promise<CompleteResult>;
  unload(): Promise<void>;
}

/**
 * Parameters from docs/research/2026-11-29-mate-phone-llm-spike.md. Exactly 4 threads: the Pixel 7's two X1 and two
 * A78 cores; 6 or 8 pull in the A55s and get SLOWER (12.2 and 0.9 tok/s against 16.3). No GPU layers, no flash
 * attention (both are for GPUs). The context is small on purpose (see context.ts BUDGET).
 */
export const ENGINE_PARAMS = {
  n_ctx: N_CTX,
  n_threads: 4,
  n_batch: 256,
  n_gpu_layers: 0,
  use_mmap: true,
  temperature: 0.2,
  maxTokens: MAX_ANSWER_TOKENS,
} as const;

/** A turn that takes longer than this is abandoned (a throttling phone, a stuck native call). */
export const TURN_TIMEOUT_MS = 45_000;
