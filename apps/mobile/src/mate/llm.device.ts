/**
 * `LlmEngine` over `llama.rn` (llama.cpp). Not unit-tested (native): every decision lives in `brain.ts` /
 * `router.ts`; this file only maps the engine interface onto the library, with the parameters the Pixel 7 spike chose
 * (see `ENGINE_PARAMS`).
 *
 * llama.rn picks its native library at run time from /proc/cpuinfo (dotprod / i8mm): the Tensor G2 has no i8mm and
 * gets the dotprod build — the spike's `Illegal instruction` came from a hand-built `+i8mm` binary, not from here.
 */
import { initLlama, type LlamaContext } from 'llama.rn';
import { ENGINE_PARAMS, type CompleteRequest, type CompleteResult, type EngineState, type LlmEngine } from './llm';

export class LlamaEngine implements LlmEngine {
  private ctx: LlamaContext | null = null;
  private st: EngineState = 'unloaded';
  private loadedPath: string | null = null;
  private loading: Promise<void> | null = null;

  state(): EngineState {
    return this.st;
  }

  load(modelPath: string): Promise<void> {
    if (this.st === 'ready' && this.loadedPath === modelPath) return Promise.resolve();
    if (this.loading) return this.loading;
    this.loading = (async () => {
      this.st = 'loading';
      try {
        await this.unload();
        this.st = 'loading';
        this.ctx = await initLlama({
          model: modelPath,
          n_ctx: ENGINE_PARAMS.n_ctx,
          n_threads: ENGINE_PARAMS.n_threads,
          n_batch: ENGINE_PARAMS.n_batch,
          n_gpu_layers: ENGINE_PARAMS.n_gpu_layers,
          use_mmap: ENGINE_PARAMS.use_mmap,
          flash_attn_type: 'off',
        });
        this.loadedPath = modelPath;
        this.st = 'ready';
      } catch (err) {
        this.ctx = null;
        this.loadedPath = null;
        this.st = 'error';
        throw err;
      } finally {
        this.loading = null;
      }
    })();
    return this.loading;
  }

  async complete(req: CompleteRequest): Promise<CompleteResult> {
    const ctx = this.ctx;
    if (!ctx || this.st !== 'ready') throw new Error('model is not loaded');
    const started = Date.now();
    let acc = '';
    const onAbort = () => void ctx.stopCompletion().catch(() => undefined);
    if (req.signal?.aborted) throw new Error('aborted');
    req.signal?.addEventListener('abort', onAbort);
    try {
      const out = await ctx.completion(
        {
          messages: req.messages,
          response_format: { type: 'json_schema', json_schema: { strict: true, schema: req.schema } },
          n_predict: req.maxTokens,
          temperature: req.temperature,
          enable_thinking: false,
          stop: ['<|im_end|>'],
        },
        (data) => {
          acc += data.token;
          req.onText?.(acc);
        },
      );
      if (req.signal?.aborted) throw new Error('aborted');
      return {
        text: out.text || acc,
        promptTokens: out.tokens_evaluated,
        outputTokens: out.tokens_predicted,
        cachedTokens: out.tokens_cached,
        ms: Date.now() - started,
      };
    } finally {
      req.signal?.removeEventListener('abort', onAbort);
    }
  }

  async unload(): Promise<void> {
    const ctx = this.ctx;
    this.ctx = null;
    this.loadedPath = null;
    if (this.st !== 'loading') this.st = 'unloaded';
    if (ctx) await ctx.release().catch(() => undefined);
  }
}
