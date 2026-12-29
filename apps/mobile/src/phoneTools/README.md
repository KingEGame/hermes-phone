# src/phoneTools — the PC agent's tools for this phone (MATE-A3)

The agent on the PC calls `phone_notify` · `phone_ask` · `phone_speak` · `phone_timer` · `phone_alarm` · `phone_event` ·
`phone_open_url` · `phone_location`; this phone does it. Server half: `server/phone_bridge/phone_tools.py` (its docstring has the
architecture). Spec: `docs/superpowers/specs/2026-11-29-phone-mate-in-app-design.md` (M2).

MATE-A4 added `alarm` (`{hour, minute, label}` on the phone; the agent passes `time: "HH:MM"`) and `event` (a calendar DRAFT:
the editor opens with title/start/end filled in, the owner saves it; the agent passes ISO-8601, the server turns it into epoch
ms; no calendar permission), and put `location` (`geo`) and `timer`/`alarm`/`event` (`calendar`) behind the owner's sensor
switches in the Mate panel: switch off, flags unread, «Пауза» → `denied` before any prompt is shown or anything is read
(`runner.ts`, `TOOL_SENSOR`). The per-call tap on `location` and `open_url` stays.

## Transport: the bridge socket, not the Mate node socket

The commands ride the existing `/v1/ws` bridge socket. Why not `wss://<pc>:8098/v1/node`: that socket is served by
Mate's `mate-node-gateway`, a separate process and repo; the `phone_bridge` plugin (where Hermes tools are registered)
cannot reach it, and a new node-protocol command would need a Mate-side card first. The bridge socket is owned by the
plugin, already authenticated per device, and already open whenever the app is. If Mate later needs these commands on
the node channel, the runner here is transport-free (`routePhoneEvent(runner, frame, send)`).

## Wire (protocol v1, additive)

    phone → PC   client.hello { …, phoneTools: ["notify","ask","speak","timer","open_url","location"] }
                 what THIS build can do; absent/empty = the PC never sends it a command (the background service's
                 own socket never says, so it is never asked)
    PC → phone   phone.cmd    { id, tool, args, ttlMs }     args are the server's normalized arguments
    phone → PC   phone.ack    { id }                        at once; no ack in 4 s = «unreachable» on the PC
    phone → PC   phone.result { id, ok, status, result?, error? }
                 status: done | denied | dismissed | unavailable | needs_foreground | failed

The PC answers the agent `offline` at once when no phone advertises the tool or the socket drops mid-call. A result is
accepted only from the device the command went to.

## Rules (`runner.ts`)

* The owner's switch (Settings → «Агент и телефон», default on) off → every command answers `denied` («stop asking»).
  Until the saved switch is read, commands are refused (fail closed).
* `phone_location` and `phone_open_url` need a tap on a confirmation on THIS phone, every call; a refusal never reads the
  position / opens the link. Location is one coarse (network) fix, read once, not stored, not logged. Only http(s) links.
* What needs the screen (a question, a confirmation, the system clock) is not attempted while the app is in the
  background: the owner gets a notification, the agent gets `needs_foreground`. The system clock is started by an
  activity start, which Android 10+ refuses silently from the background.
* Message text, URLs and positions are never logged.

## Native (`modules/hermes-background/…/PhoneTools.kt`)

Needed for: the timer (`AlarmClock.ACTION_SET_TIMER` with an int length — RN's `Linking.sendIntent` sends numbers as
doubles, which the clock ignores), text-to-speech, one coarse location fix. Manifest: `SET_ALARM`, `ACCESS_COARSE_LOCATION`.
Notification, question, link are JS only (`nodeNotify`, `PromptStore`, `Linking`). An APK built before this card has none
of the native functions: it advertises only `ask` and `open_url` and answers the rest `unavailable`.

## Not done (follow-ups)

* A timer / alarm that works with the app closed (a native `AlarmManager` timer with its own notification instead of the
  system clock); `phone_alarm`.
* `phone_ask` with buttons in a notification while the app is in the background (needs its own answer channel — the node
  one is Mate's).
* `phone_snapshot` (explicit owner request + on-screen confirmation, spec M2) — deliberately not built here.

## Tests

`npm test` → `phoneTools.test.ts` (wire, runner on a fake phone, prompt store, and the whole path on a fake socket);
server: `phone_tools_test.py` (stdlib), `phone_tools_adapter_test.py` (real adapter + fake phone, Hermes' interpreter).
