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
| `events.ts` | emitters for the other layers: `nodeEvents.face` (MP-N4 subscribes here), `.notify`, `.link`, `.config`, `.audio` (`audio.ctl`), `.tts` (the speaker: started + envelope, ended, duck) |
| `tts.ts`, `tts.device.ts` | `NodeSpeakerBridge`: native speaker events → `nodeEvents.tts`, native-only frames → `channel.touch()`, the audio config → the speaker |
| `indicators.ts`, `liveIndicators.ts` | the §6.3 indicator table as a pure function, and the state the face's strip reads once per frame |
| `presence.ts`, `presence.device.ts` | `NodePresenceController` (when a camera burst may run, heat, tempo, the label frame) and its native binding — see "Presence" |
| `presence-golden/` | the PC's posture-geometry golden vectors (`presence_geometry.json`), written by the Mate script `scripts/presence_export_for_node.py` |
| `view.ts` | pure helpers for Settings and the in-app cards |
| `onboarding.ts`, `permissions.device.ts` | the first-run wizard (MATE-A2): steps, permission rows, the phone's own consent (`node_consent_mic\|camera`, only ever restricts the PC's `consent.*` via `withLocalConsent`), entry rules; and the Android permission calls |
| `sensors/` | the other phone sensors (MATE-A4): `gate.ts` (consent flags, fail closed; may a sensor run / report), `motion.ts`, `light.ts`, `data.ts` (notification tally, usage, the `fact.sensor.node` payload + throttle), `controller.ts` (WHEN each runs), `prefs.ts`/`live.ts` (the store), `rows.ts`, `SensorSwitchesCard.tsx`, `device.ts` — see "Sensors" below |
| `socket.ts` | native OkHttp socket (bundled root CA) that hands the close CODE to the channel |
| `NodeProvider.tsx`, `NodeNotifyHost.tsx`, `NodeSettingsCard.tsx` | React wiring, cards, the Settings «Mate node» card |
| `fixtures/` | copy of the Mate repo's `tests/fixtures/node_protocol/` + `check-fixtures.ts` |

Rules this layer keeps: consent flags fail closed (default false, every stop path releases the sensor); the sensor code is the
microphone (MP-N15), the speaker (MP-N16) and the presence camera (MP-N17), all below; a token is never logged and never shown;
message, audio and image content is never logged and no image is ever stored.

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
* The speaker (MP-N16, below) is native too; the presence camera (MP-N17) is another card: its fixtures are copied here, nothing else.

## The speaker (MP-N16, protocol 1.1)

The PC speaks; the phone plays. `tts.begin|chunk|end|stop` (24 kHz PCM16 in JSON text frames) are routed by the native module
**before** JS sees the socket text, and `tts.state` goes back the same way:

    gateway ─ tts.* ─▶ HermesBackgroundModule.onMessage ─ looksLikeTts? ─▶ NodeSpeaker.onFrame ─▶ SpeakerEngine (pure, JVM-tested)
                                      │ (key order is not a contract: "type" is searched, not prefix-matched) │ AudioTrack, USAGE_VOICE_COMMUNICATION,
                                      └─ onNodeFrame (≈ every control frame, ≤ 4/s for chunks) ─▶ channel.touch()     │ MODE_IN_COMMUNICATION, built-in speaker
    gateway ◀─ tts.state started|done|stopped|failed ◀──────────────────────────────────────────────────────────────┘ (the echo canceller's reference)
                           └─ onNodeTts started{envelope, startedMs}|ended|duck ─▶ nodeEvents.tts ─▶ face mouth, indicator strip

* **Queue and order:** sentences play in the order of their `tts.begin`, gapless through one `AudioTrack`; playback starts at
  100 ms buffered or the whole sentence, whichever is first. The engine feeds the speaker ≤ 400 ms ahead of its head, so a flush
  throws away little and a stop of ONE sentence rewinds the others (a sentence that was only buffered starts over, a partly played
  one continues where it was).
* **`started` is the first AUDIBLE sample** (the `AudioTrack` timestamp, converted to this phone's wall clock), not the time the
  head was noticed: the mouth is anchored to it (`FaceController.applyTts`) and the PC's breaker needs it within 3 s. A speaker that
  does not move for 1 s is reported `failed: no_output` so the PC falls back instead of staying silent.
* **Barge-in (§4.7):** the mic gate opening while the speaker plays (`GateMachine.onOpen`, tts gate 0.6 / 150 ms) ducks the speaker
  by `audio.duck_db` (−12 dB) at once and locally; `tts.stop` (the PC confirmed the owner) pauses and flushes in one call; with no
  stop the volume ramps back after 1.5 s. A stop also ends the duck, so the next reply starts at full volume.
* **No double voice:** the node route sends no `cmd.pet.speak`; if one arrives anyway while the node speaks, for the same reply
  (`id` = correlation id) or within 1.5 s of a sentence, the face ignores it (`ttsOwnsMouth`). The PC-speaker fallback is untouched.
* **Indicators (§6.3):** `indicators.ts` is the table as a pure function (one test per row); `liveIndicators.ts` keeps the facts;
  `face/IndicatorStrip.tsx` draws the strip inside the face box, so on the desk it drifts with the face and burns in nowhere. It
  does not look at config (`face.caption: false` hides the caption under the face, never the dots). The strip's caption is drawn
  in the strip itself, not in the face's caption line. The local gate event (`onNodeAudio {type:'gate'}`) brightens the glyph within a
  frame; the listening meter reads `nodeAudioLevelDb()` (last ≈30 ms, polled at 10 Hz while the expression is `listening`).
* **Fail closed:** a closed socket stops the speaker at once (nothing can be reported any more); a destroyed JS runtime or switching
  the node off silences it; `speaker` is declared in `node.hello` only in a build that has it. No consent flag (§6.1: playback only).
* Needs `MODIFY_AUDIO_SETTINGS` (normal permission, from `plugins/with-node-sensors.js`). Volume is a software gain on the track
  (`audio.volume`); the system call volume is left to the owner. Other audio on the phone is affected while a reply plays (§4.3).
* Nothing is written to disk; sentence text and audio are never logged, and the `text` of `tts.begin` is dropped by the parser.

## Presence (MP-N17, protocol 1.1)

The phone looks at the desk with the front camera in short **bursts** and tells the PC three things: is someone there, how
are they sitting, how sure are we. `presence.ts` (`NodePresenceController`) decides WHEN a burst may run; native
(`NodePresence.kt`, `NodePresenceCore.kt`, `NodePresenceService.kt`) opens the camera, runs the models and answers with
**labels**. `presence.device.ts` binds the native module. Frames never leave the phone: there is no code that could write,
encode or send one (acceptance P3, below).

    JS (presence.ts)                      native (NodePresence.kt)                          PC
    tick every 1 s ─ due? ─ burst(id,{frames,posture}) ─▶ CameraX ImageAnalysis, 320×240, ≤ 5 fps, KEEP_ONLY_LATEST
                                           per frame: BlazeFace short range ─ face? present
                                                       no face (or a posture burst): Pose Landmarker lite ─ shoulders ≥ 0.5 → present
                                           close the camera ◀ 5 frames or 4 s
    ◀─ onNodePresence {camera open/closed}, {burst: labels} ─┘
    channel.sendPresence(labels) ─ live frame `fact.presence.node` (no seq, no outbox, no ack, ≤ 512 B) ─────────────▶ gateway → node_presence.json

* **Tempo:** a burst every `presence.period_present_s` (30 s) while someone is present, `period_absent_s` (10 s) when absent or
  unknown; both doubled while the battery is at or above `charge.warn_temp_c` (38 °C). The period goes in the frame (`period_s`)
  so the PC's staleness window (`max(60, 3 × period)`) is right.
* **Heat:** paused at `presence.pause_above_c` (40 °C) or Android thermal status ≥ 2 (MODERATE); resumed only below
  `resume_below_c` (38 °C) **and** with the status under 2 (hysteresis; `heatPaused`). A `thermal_pause` event goes out once per
  pause; nothing is sent while paused, so the PC's camera serves (a stale node file is *unknown* for fusion, never *absent*).
* **Quiet hours / consent / the 65 s rule:** the service is stopped and the camera never opened; a consent flip releases it before
  the config ack; `sensors_on.camera` is true only while a burst has the camera open.
* **Start rules (§2.2, §6.2):** the service (type `camera`, notice «Mate: камера») is started only from the visible desk activity,
  `START_NOT_STICKY`, one attempt per resume; a refused start is `fact.node.event sensor_blocked sensor:"camera"` once. The CAMERA
  permission is the QR scanner's; the owner grants it at runtime once (`blocked:no_permission` until then).
* **Unknown is not absent:** camera in use (another app, the USB webcam mode: CameraX `ERROR_CAMERA_IN_USE`), a dark frame (mean
  luma < 12), no frames, a model error → `present: null` with a `reason`; the PC's own camera serves.
* **Posture:** asked for on every `pose_every`-th burst (3) and whenever the last label was not "present". The geometry is the PC's
  (`sensors/camera.py`: `compute_metrics`, `label_posture`, `aggregate_burst`), ported in `NodePresenceCore.kt` and held equal by
  golden vectors the PC writes (`scripts/presence_export_for_node.py` in the Mate repo → `presence-golden/presence_geometry.json`):
  labels equal on every vector, `upright_deg` within 0.1°. `upright_deg` is sent raw; the PC applies the owner's calibration.
* **Confidence:** with a posture it is the PC's merged landmark confidence; present without a usable posture it is the mean
  detection score; absent it is the share of frames that agreed nobody was there; unknown is 0.
* **Wake on presence (§5.6):** `DeskScreen.presence()` wakes the desk screen from `dark`/`off` on a label change `false → true`
  (an unknown label in between does not count as a change), locally, outside quiet hours; `liveDesk.onPresence` is fed by the controller.
* **Indicators:** `liveIndicators.setCamera(view)`; the camera glyph pulses at each burst, with «камера: рядом» / «камера: никого» /
  «камера: пауза» (+ «выключена», «недоступна» for consent off / OS refused).
* **Models** (assets of the module, Apache-2.0, from the MediaPipe model garden): `blaze_face_short_range.tflite` (230 KB),
  `pose_landmarker_lite.task` (5.8 MB). The **CPU delegate** is used: the GPU delegate needs a GL thread the service does not own and
  its benefit on the Tensor G2 is not measured (MP-N19). Not measured on a device: burst latency, CPU, heat.
* **P3 static check:** `npm run check:presence-privacy` (also run by `npm test`, `presence.privacy.test.ts`): no `ImageCapture`,
  `takePicture`, `Bitmap.compress`, `MediaStore`, `FileOutputStream`, file writers, encoders, preview surfaces or media modules in
  the presence files; the only visible Kotlin types are `PresenceLabels` (booleans, numbers, short strings) and the service.

## Sensors (MATE-A4)

Six switches on the Mate panel («Датчики телефона»), each the owner's own consent for ONE sensor; spec section «M2 / MATE-A4».

| id | what | where it is decided | what leaves the phone |
|----|------|---------------------|-----------------------|
| `motion` | accelerometer → лежит / в руках / движется, «взял в руки» | `sensors/motion.ts` (labels), `controller.ts` (when) | the label; event `picked_up` (≤ 1 / 10 s) |
| `light` | light sensor → тёмно / сумерки / светло / очень светло | `sensors/light.ts`; the desk's level via `liveDesk.setAmbient` | bucket + lux |
| `geo` | coarse position, only for the agent's `phone_location` | `phoneTools/runner.ts` (+ the owner's tap on EVERY call) | nothing on its own |
| `notifications` | other apps' notifications (NotificationListener) | native `NodeNotifications.kt` → `data.ts` `NotifTally` | total + ≤ 5 app labels; never a title, text, package |
| `calendar` | `phone_timer` / `phone_alarm` / `phone_event` (intents; no calendar permission) | `phoneTools/runner.ts` | nothing |
| `usage` | UsageStats → minutes of screen, switches, longest focus | native `NodeUsage.kt` | four numbers, no app names |

* **Gate** (`gate.ts`): a flag is on only when the stored value is `'1'`; flags not read yet, an unknown pause, «Пауза» → nothing runs and the tools answer `denied`. Quiet hours stop the four passive ones. `liveSensors` (`live.ts`) is the one store the provider, the panel and the agent's tools read.
* **Two steps** for what goes to the PC: the owner's flag here AND `config.consent.sensors` from the PC AND a live link AND `gw.hello.features.sensors ≥ 1` (`mayReportToPc`). Motion and light also work for the phone alone (desk wake, face brightness) on the flag only. The PC's Mate gateway (today `features = audio, tts, presence`) hears nothing until it lists `sensors` — `channel.sendSensors` refuses, and so does the `picked_up` event.
* **Frame** `fact.sensor.node` (live: no seq/outbox/ack, ≤ 512 B, `protocol.ts` `checkSensors` is a closed list at every level); `fact.node.status.sensors_on.sensors` is true only while something is being reported.
* **When they run:** motion/light only while the app is on screen; the notification listener and usage polling only while they can be reported; the channel's rules (§6.2 — consent withdrawn, 65 s of silence, close codes) reach them through `controller.control()`. A refused start is one attempt per resume.
* **System accesses:** notifications and usage stats are granted by the owner on Android's own pages (`openSensorAccessPage`); without them the indicator says «нужно разрешение Android».
* **Not covered without a device:** `NodeSensors.kt` (SensorManager), the real `NotificationListenerService` binding, `UsageStatsManager.queryEvents`, the alarm/calendar intents — compiled and the pure cores JVM-tested, not run on a phone. Thresholds in `motion.ts` / `light.ts` are `[proposal]` numbers to tune on the Pixel 7.

```bash
npm run check-fixtures        # MANIFEST.sha256 vs files (36), and vs the Mate repo (MATE_REPO=…) when reachable
npm run check:presence-privacy  # P3: no image can be written/encoded/exported by the presence package (also inside `npm test`)
npm run live:node             # the real NodeChannel against a real gateway on a test port (needs the Mate repo)
npm run test:kotlin           # JUnit of the pure Kotlin (microphone gate/chunker/queue/frames and the speaker's queue/stop/duck) on a JVM; no Gradle/SDK needed
npm run live:node-audio       # the phone's real Kotlin gate -> the real gateway (protocol 1.1) -> a fake mate-voice-vad link;
npm run live:node-presence    # the app's real NodeChannel + NodePresenceController (scripted camera) -> the real gateway: features, live frames, node_presence.json, consent off before the ack
npm run live:node-speaker     # the phone's real Kotlin speaker engine (simulated real-time speaker) <- the real gateway: order, started/done, played_ms, barge-in stop, no text/path leaks
                              # LIVE_NODE_AUDIO_RAW=clip.raw LIVE_NODE_AUDIO_MODEL=…/silero_vad.onnx for a real clip + Silero
```

Not covered by an automated run: the Android-only Kotlin (`NodeAudio.kt`, `NodeAudioService.kt`, `NodeSpeaker.kt`, `NodePresence.kt`,
`NodePresenceService.kt`, the module glue) is type-checked against the platform jars but not executed without a device; AEC quality, the
echo return loss of the speaker route, the duck/stop latency on the real radio hop, a real foreground-service start from the desk
activity, and the presence camera's burst latency, CPU and heat (CameraX + MediaPipe on the Tensor G2) are the hardware acceptance.
