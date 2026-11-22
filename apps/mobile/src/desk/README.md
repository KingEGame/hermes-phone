# src/desk — desk mode (MP-N5)

The phone as a desk appliance: the face full screen, immersive, safe for OLED, back after a restart without a tap.
Spec: Mate repo `docs/superpowers/specs/2026-11-21-mate-node-protocol.md` §3.4, §6 (A6a, A7), card MP-N5.

| File | Role |
|------|------|
| `schedule.ts` | quiet hours and the scheduled level (floor, night maximum, day level) |
| `dim.ts` | level under heat, idle and long-speech pixel dim, heat frame cap, overlay alpha (pure) |
| `drift.ts` | whole-face drift position from elapsed seconds (pure) |
| `screenMode.ts` | `DeskScreen`: face / dark / off, and the wake rules (touch, open ask) |
| `liveDesk.ts` | the desk state the node channel feeds: config, asks, speaking clock; `evaluate()` each second |
| `DeskMode.tsx` | the screen: drifted face, black overlay, keep-awake while charging, immersive, touch = wake, long press = Home |
| `layout.ts` | MP-N8: face square + caption rect from the screen size and drift margin (pure), and the face-colour background |
| `orientation.ts` / `orientationNative.ts` | MP-N8: landscape lock while the face is shown, previous lock restored on exit (pure lifecycle / `expo-screen-orientation` port) |
| `DeskSettingsCard.tsx` | Settings switch, «Show the face now», the battery-optimisation list |
| `deskPrefs.ts` | the switch in the secure store; the navigator reads it for the first screen |

Native: `HermesBackground.setDesk(immersive, brightness)` (Kotlin, `HermesBackgroundModule.kt`); without it the desk
keeps the software dim only. HOME filter: `plugins/with-desk-launcher.js`.

Orientation (MP-N8): `app.json` has `orientation: "default"` (manifest `unspecified`), the app locks portrait itself at
start (`App.tsx`, skipped when it opens on the face), and `DeskMode` locks landscape on mount and restores on exit. The
manifest is left free on purpose: after a reboot the HOME launch then starts in the stand's own (sideways) orientation,
and the runtime lock covers the rest (Android: `requestedOrientation` overrides the manifest, also with auto-rotate off).

Known limits (not done): the speaking face's white **area** is not limited (time only, through the pixel dim; area needs
a renderer change); `off` is black at the minimum brightness with the app still running, not a panel power-off
(that needs a native wake lock); the light-sensor hook is Phase 3 and absent.

```bash
node --import tsx --test src/desk/*.test.ts     # from apps/mobile
```
