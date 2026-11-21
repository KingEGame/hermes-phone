# src/node — the Mate node channel (Phase 1)

The phone keeps a second, TLS-pinned socket to `wss://<pc>:8098/v1/node` (the PC unit `mate-node-gateway`).
Spec: Mate repo `docs/superpowers/specs/2026-11-21-mate-node-protocol.md` (§2–§6). This is the phone side of card MP-N3.

| File | Role |
|------|------|
| `protocol.ts` | wire types, frame validators, builders, close/error codes (port of `core/node_protocol.py`) |
| `channel.ts` | pure state machine: hello → config → live, skew, 120 s "PC offline", backoff, close codes, dispatch, dedupe |
| `outbox.ts` | `node_outbox` SQL (write-before-send, replay, ack, collapse, caps) over a small `NodeDb`; `outbox.device.ts` binds expo-sqlite |
| `configCache.ts` | config defaults, per-key apply with `rejected`, cache in the outbox DB's `node_meta` |
| `status.ts` | §3.7 payload, 24 h charge stats, `fact.node.event` detection, the status loop |
| `events.ts` | emitters for the other layers: `nodeEvents.face` (MP-N4 subscribes here), `.notify`, `.link`, `.config` |
| `view.ts` | pure helpers for Settings and the in-app cards |
| `socket.ts` | native OkHttp socket (bundled root CA) that hands the close CODE to the channel |
| `NodeProvider.tsx`, `NodeNotifyHost.tsx`, `NodeSettingsCard.tsx` | React wiring, cards, the Settings «Mate node» card |
| `fixtures/` | copy of the Mate repo's `tests/fixtures/node_protocol/` + `check-fixtures.ts` |

Rules this layer keeps: no microphone/camera/sensor code (consent flags exist in the protocol, all false, fail closed);
no new foreground-service type (the existing `remoteMessaging` service keeps the process alive); a token is never
logged and never shown; message text is never logged.

```bash
npm run check-fixtures        # MANIFEST.sha256 vs files, and vs the Mate repo (MATE_REPO=…) when reachable
npm run live:node             # the real NodeChannel against a real gateway on a test port (needs the Mate repo)
```
