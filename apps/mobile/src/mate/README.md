# src/mate — the phone's own Mate (MATE-L1)

Spec: `docs/superpowers/specs/2026-11-29-phone-mate-in-app-design.md` («Архитектура «разговор на телефоне, работа на ПК»»,
section «M3 / MATE-L1»). Measurements: `docs/research/2026-11-29-mate-phone-llm-spike.md`.

The conversation lives on the phone (local Qwen3 1.7B through `llama.rn`); the PC is the executor. The phone never writes
`state.db` or the brain vault: what leaves it is TEXT for the PC to act on.

```
utterance ─ context.ts ─▶ engine.complete (JSON schema, streamed) ─ router.ts ─▶ Route
   reply                    → spoken sentence by sentence (SayStreamer: the first one early)
   pc_task / pc_tool /      → outbox.ts (written first) → dispatch.ts → PcPort → PC chat «Mate (телефон)» | triage card
   remember                 → offline: stays queued, Mate says so; link back: flushOutbox, Mate says what went out
PC answer in that chat ─ pcReply.ts ─▶ read out + noted in the talk (`notePcResult`)
```

| File | What it decides | Native? |
|---|---|---|
| `router.ts` | `ROUTE_SCHEMA`; `parseRoute` repairs the model's JSON (missing `say`, think blocks, aliases) and **never turns a guess into an action** (prose / truncated / unknown route = a spoken reply); `SayStreamer` | no |
| `context.ts` | system prompt (≤ 260 est. tokens), facts from `user/*.md` under a budget, trimmed history, the per-turn tail (clock + PC state) in the LAST user message so the system prefix stays byte-identical (KV cache reuse) | no |
| `outbox.ts` | offline queue: write-before-send, order, dedupe (5 min), cap 40, expiry 3 days | no |
| `dispatch.ts` | Route → text for the PC (`pcMessage`) or a triage card; 4xx = drop, anything else = retry later; spoken outcome | no |
| `brain.ts` | one serialized turn: prompt → model (45 s cap) → route → dispatch → speak; history; `flushOutbox` | no |
| `facts.ts` | cache of `GET /v1/memory/user`; a failed refresh never empties it | no |
| `models.ts` | choose a model, ranged chunked download with resume, md5 + size check, one re-download of a corrupt file | no |
| `pcPort.ts` | the bridge client as a `PcPort` (one persistent PC chat, replaced once if it vanished; board from `GET /v1/kanban`) | no |
| `pcReply.ts` | what the PC answered, as two short spoken sentences; which session rows are results | no |
| `llm.ts` | the `LlmEngine` seam and the spike's parameters (4 threads, n_ctx 2048, no GPU) | no |
| `llm.device.ts` | `llama.rn` engine | yes |
| `models.device.ts` | expo-file-system IO for the download | yes |
| `store.device.ts` | AsyncStorage keys, `speakLocal` (Android TTS) | yes |
| `MateBrainProvider.tsx`, `MateBrainCard.tsx` | wiring + the «Разговор на телефоне» card on the Mate panel | yes |

## PC side (`server/phone_bridge`)
- `GET /v1/models/local` — `*.gguf` in `PHONE_BRIDGE_MODELS_DIR` (default `~/.hermes/phone_bridge/local_models`): name, size,
  sha256, md5, `recommended` (Qwen3 1.7B Q4_K_M). `GET /v1/models/local/{name}` streams it with `Range` (resumable).
  Name = one plain `*.gguf` file name inside the folder; the folder path never appears in a response.
- `GET /v1/memory/user[?limit]` — the owner's `user/*.md` facts, pinned first then newest, bodies cut to 1200 chars, `rev`.
- Tests: `localmodels_test.py`, `memory_test.py` (UserNotesTests), `smoke_test.py` (both routes behind the device token).

## Privacy / limits
- Nothing here sends audio. The microphone text comes from Android's `SpeechRecognizer`; the PC receives the router's `task`.
- A model must be put into `local_models` on the PC by the owner; the app only downloads it (Wi-Fi/Tailscale, TLS pinned).
- Not verified on a device (see the card's handoff): the real `llama.rn` load, TTS of streamed sentences, the download over
  the real link, battery/RSS over an hour.
