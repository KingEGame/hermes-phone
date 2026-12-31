# Hermes Phone

Android client for the **Hermes Gateway** on your PC. Every chat lives in the PC's
`~/.hermes/state.db`, so the same conversation is available from the phone, the terminal
(`hermes --resume <id>`), the desktop app, Telegram and Discord.

```mermaid
flowchart LR
  Phone["Hermes Phone (APK)"] -->|"REST + WebSocket :8097 over Tailscale"| Bridge["Gateway plugin phone_bridge"]
  Bridge -->|"inbound MessageEvent (platform=phone)"| GW["Hermes Gateway"]
  GW --> DB[("~/.hermes/state.db")]
  Bridge -->|"read-only poll → live push"| DB
  CLI["CLI / desktop / Telegram / Discord"] --> DB
```

| Piece | Where |
|------|------|
| Server (Gateway platform plugin) | `server/phone_bridge/` (installed into `~/.hermes/plugins/phone_bridge` by `scripts/install-bridge.sh`) |
| App | `apps/mobile` (Expo / React Native) — `src/bridge/` core, screens Pair → Sessions → Chat → Settings |

## What works

- **One history.** Sessions from every source are listed live (working / idle / ended).
- **Write anywhere.** New chats from the phone, and continuing *any* session (PC terminal, desktop,
  Telegram…). The bridge attaches a phone route exactly like gateway `/resume` (the session then
  belongs to the phone route, same as `/resume` does on any platform). While another client is
  mid-turn in that session the phone gets `409 SESSION_BUSY` instead of interleaving.
- **Live + reconnect-safe.** Every message has a monotonically increasing id; after a drop the app
  sends `since` and the bridge replays what it missed. Sends are idempotent (`clientMessageId`).
- **Live replies.** Answers stream onto the phone as the model writes them (gateway streaming, `edit`
  transport), plus tool progress and slash-command output that never reaches `state.db`.
- **No addresses to type.** At home the app finds the PC on the Wi-Fi; it remembers every address the PC
  reports (Wi-Fi IP, Tailscale IP, MagicDNS) and uses the best reachable one — Wi-Fi with the VPN off at
  home, Tailscale outside. It re-checks on reconnect and when the app comes to the foreground.
- **One-tap pairing.** Tap the PC in the app → a notification + `http://127.0.0.1:8097/pair` show the
  phone with a 4-digit code → **Allow**. The code/QR flow still works (e.g. over Tailscale only).
  "Disconnect" in the app also revokes the token on the PC.
- **Projects.** The same projects as the desktop sidebar (`hermes project ls`): browse each project's
  sessions from every client, and **New chat in <project>** starts the agent with that project's folder
  (a plugin system-prompt section tells it to work there and read its AGENTS.md). Sessions are matched to
  projects by `cwd` / `git_repo_root` (after `realpath`, so `/data` and `/mnt/data` agree).
- **Photos and files.** Attach photos (system photo picker), a camera shot or any file; they reach the agent
  like Telegram attachments (images as vision input, other files as cached paths it can read). Up to 10 files,
  25 MB per message.
- **Notifications while the app is closed.** An Android foreground service (`modules/hermes-background`, Kotlin)
  keeps one quiet WebSocket to the bridge and notifies when a chat from the phone gets its answer; tapping opens
  the chat. It reconnects on network changes, after reboot and app updates, and stops when the phone is
  unpaired or revoked. Toggle: Settings → Notifications. No Google/Firebase involved.
- **Home-screen widget.** `modules/hermes-widget` (Kotlin `AppWidgetProvider`) shows the PC's own picture —
  «3 сессии работают» + when it last did something — with «Новый чат» and «Диктовка» one tap away
  (`hermes-phone://quick/…`, the same links the launcher shortcuts fire) and ↻ to ask for a fresh snapshot.
  Fed by the background service's socket while the app is closed and by the app itself while it is open;
  when the socket is gone it says «Нет связи с ПК» instead of showing a stale count. Add it from
  Settings → Home screen (or long-press the app icon → Widgets).
- **Project chats work in the project folder.** Besides the prompt section, a `pre_tool_call` hook sets the
  project folder as the session's working directory on the first tool call (terminal and file tools resolve
  against it; the agent can still `cd` elsewhere).
- **Composer parity with the desktop chat.** Typing `/` lists the gateway's real command registry (the same
  rows the desktop popover shows, with argument hints and subcommands); the model chip in the header switches
  *this chat's* model from the same provider/model inventory the desktop picker uses; the mic dictates with the
  phone's own speech recognizer, and partial text lands in the input like typed text.
- **The transcript reads like the PC's.** Agent plumbing never shows up as your message: the gateway's
  "message origin" wrapper is stripped, compaction handoffs are hidden, model-switch markers and interrupted-turn
  notes render as a system line, photo/document annotations become attachments (thumbnails come from the PC's
  Hermes cache), and assistant rows keep their reasoning block and tool calls (name, arguments, result).
- Gateway slash commands work from the phone (`/new`, `/stop`, `/model`, …).

## Set up

On the PC:

```bash
bash scripts/install-bridge.sh                         # links ~/.hermes/plugins/phone_bridge -> server/phone_bridge
echo 'PHONE_BRIDGE_ENABLED=true' >> ~/.hermes/.env      # optional: PHONE_BRIDGE_PORT (8097)
echo 'PHONE_BRIDGE_ALLOW_ALL_USERS=true' >> ~/.hermes/.env
hermes plugins enable phone-bridge
hermes config set streaming.enabled true              # live replies; then keep other platforms as they were:
hermes config set streaming.transport edit
# for p in telegram discord slack …: hermes config set display.platforms.$p.streaming false
systemctl --user restart hermes-gateway                # or: hermes gateway restart
```

Streaming in Hermes is one global switch that per-platform settings can only narrow, so enabling it for
the phone means explicitly turning it off for every other platform (done on this PC; backup:
`~/.hermes/config.yaml.bak-phone-stream`).

In the app tap your PC under **On this Wi-Fi** and press **Allow** on the PC. Away from home: open
`http://127.0.0.1:8097/pair` on the PC and scan the QR / type the 8-digit code (deep link `hermes-phone://pair?...`).

## Develop

```bash
npm install
npm test                      # typecheck + unit tests (apps/mobile)
npm run e2e                   # live: real bridge + real gateway SessionStore on a COPY of state.db
npm run gate                  # what pre-push and CI run
npm run release:apk           # prebuild --clean → signed release APK → dist-apk/
```

Server tests (gateway venv python): `server/phone_bridge/smoke_test.py` (REST/WS/pairing) and
`server/phone_bridge/bind_test.py` (continuing a non-phone session through the real `SessionStore`).

`server/phone_bridge/revoke_test.py` covers admin revoke (CLI + live `DeviceStore` + WebSocket close).

### Paired devices: list and revoke (on the PC)

Hermes has no plugin hook for a `hermes phone` subcommand, so use the CLI file directly (plain `python3`, stdlib only):

```bash
python3 ~/.hermes/plugins/phone_bridge/cli.py list                 # paired devices and their status
python3 ~/.hermes/plugins/phone_bridge/cli.py revoke <device-id>
python3 ~/.hermes/plugins/phone_bridge/cli.py fingerprint          # TLS fingerprint for pinning
```

A running bridge picks the revoke up from `devices.json` within about a second, no restart: the device's WebSocket is
closed and its next request gets 401. The bridge never writes a stale copy back over a revoke.

`docs/` describes the earlier Cursor Hub design and is kept for history only.
