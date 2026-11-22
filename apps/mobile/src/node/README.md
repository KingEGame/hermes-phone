# src/node — the Mate node channel (Phase 1 + microphone, protocol 1.1)

The phone keeps a second, TLS-pinned socket to `wss://<pc>:8098/v1/node` (the PC unit `mate-node-gateway`).
Spec: Mate repo `docs/superpowers/specs/2026-11-21-mate-node-protocol.md` (§2–§6). This is the phone side of card MP-N3.

| File | Role |
|------|------|
| `protocol.ts` | wire types, frame validators, builders, close/error codes (port of `core/node_protocol.py`) |
| `channel.ts` | pure state machine: hello → config → live, skew, 120 s "PC offline", 65 s "gateway silent → release the sensors", backoff, close codes, dispatch, dedupe |
| `audio.ts`, `audio.device.ts` | `NodeAudioController` (when the microphone may run) and its native binding — see below |
| `outbox.ts` | `node_outbox` SQL (write-before-send, replay, ack, collapse, caps) over a small `NodeDb`; `outbox.device.ts` binds expo-sqlite |
| `configCache.ts` | config defaults, per-key apply with `rejected`, cache in the outbox DB's `node_meta` |
| `status.ts` | §3.7 payload, 24 h charge stats, `fact.node.event` detection, the status loop |
| `events.ts` | emitters for the other layers: `nodeEvents.face` (MP-N4 subscribes here), `.notify`, `.link`, `.config`, `.audio` (`audio.ctl`) |
| `view.ts` | pure helpers for Settings and the in-app cards |
| `socket.ts` | native OkHttp socket (bundled root CA) that hands the close CODE to the channel |
| `NodeProvider.tsx`, `NodeNotifyHost.tsx`, `NodeSettingsCard.tsx` | React wiring, cards, the Settings «Mate node» card |
| `fixtures/` | copy of the Mate repo's `tests/fixtures/node_protocol/` + `check-fixtures.ts` |

Rules this layer keeps: consent flags fail closed (default false, every stop path releases the sensor); the only sensor
code is the microphone (MP-N15, below) — no camera yet (MP-N17); a token is never logged and never shown; message and
audio content is never logged.

## The microphone (MP-N15, protocol 1.1)

`audio.ts` (`NodeAudioController`) decides WHEN the microphone may run; native decides nothing and captures. `audio.device.ts`
binds the native module. Split on purpose:

    JS  audio.ts  ── start/stop/config(socketId, audio group) ──▶  native NodeAudio (hermes-background module)
                                                                    AudioRecord 16 kHz mono, AEC + NS (AGC off)
                                                                    → Silero VAD gate (ONNX; RMS fallback, never stops the mic)
                                                                    → chunker (3 frames = 90 ms; chunk 0 up to 34 frames incl. 480 ms pre-roll)
                                                                    → 2 s drop-oldest queue → audio.start/chunk/end/hb on the node socket

* JS never sees a sample; frames are built natively as JSON and written to the same OkHttp socket the channel uses.
* Nothing is written to disk: the pre-roll ring and the queue are RAM only. Audio content is never logged.
* The phone gate is tuned for recall (`gate_start 0.35`, `gate_stop 0.25`, 2.1 s hangover); the PC recorder stays the authority.
* The microphone starts only from the visible activity (`nodeAudioStart`): no receiver, no boot hook, no `START_STICKY`
  (`NodeAudioService`, type `microphone`, is `START_NOT_STICKY` and refuses to record without a fresh permit; Android 14+
  forbids starting it from `BOOT_COMPLETED` anyway). A refused start is one `sensor_blocked` event and one attempt per
  resume — never a retry loop. The manifest entries come from `plugins/with-node-sensors.js` only.
* Fail closed (voice spec §6.2): a consent flip to false releases the mic before `node.config.ack` is sent; 65 s without a
  gateway frame releases it (the next gateway frame brings it back); a closed socket kills the uplink and nothing is
  replayed; a destroyed or reloaded JS runtime releases it.
* `audio.*` is sent only when `gw.hello.features.audio >= 1`. `node.hello` declares `mic` only in a build that has the native
  microphone (`extraCapabilities`); the gateway still answers NOT_ENABLED without the owner's consent.
* The app's wake-word listener and the node microphone arbitrate through `src/audio/micLock.ts`: the owner's dictation
  (`holdMic`) yields the node mic at once and gives it back after 3 s of quiet; while the node mic listens, the wake
  listener stays off (`nodeMicOn`).
* The speaker (MP-N16) and the presence camera (MP-N17) are other cards: their fixtures are copied here, nothing else.

```bash
npm run check-fixtures        # MANIFEST.sha256 vs files (36), and vs the Mate repo (MATE_REPO=…) when reachable
npm run live:node             # the real NodeChannel against a real gateway on a test port (needs the Mate repo)
npm run test:kotlin           # JUnit of the pure microphone logic (gate, chunker, queue, frames) on a JVM; no Gradle/SDK needed
npm run live:node-audio       # the phone's real Kotlin gate -> the real gateway (protocol 1.1) -> a fake mate-voice-vad link;
                              # LIVE_NODE_AUDIO_RAW=clip.raw LIVE_NODE_AUDIO_MODEL=…/silero_vad.onnx for a real clip + Silero
```

Not covered by an automated run: the Android-only Kotlin (`NodeAudio.kt`, `NodeAudioService.kt`, the module glue) is
type-checked against the platform jars but not executed without a device; AEC quality and a real foreground-service start
from the desk activity are the hardware acceptance of the card.
