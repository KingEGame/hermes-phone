# src/face — Mate's face on the phone (MP-N4)

The app draws the same 13 expressions as the PC face (`Mate: src/outputs/face/`), from the same
`runtime/face/expressions.toml`, moves like it, and its stills match the PC's PNGs (acceptance A8 of
`Mate: docs/superpowers/specs/2026-11-21-mate-node-protocol.md`).

```
expressions.json ─ spec.ts ─┐
                            ├─ render.ts + glyphs.ts ─► DrawList ─ svg.ts ─► SvgNode tree ─► FaceView.tsx (react-native-svg)
motion.ts (tween, blink, …) ┘        (pure, 480 design px)             └─ serialize() ─► resvg (scripts/face-svg-parity.ts)
                                                                        raster.ts (tests: AA-off rasteriser of the DrawList)
nodeEvents.face ─► controller.ts (FaceController) ─► FaceView        galleryModel.ts ─► gallery.tsx
```

| File | What |
|---|---|
| `spec.ts` | Types, validation and parsing of `assets/expressions.json` (twin of `spec.py`). |
| `render.ts`, `glyphs.ts` | `renderExpression(expr, t, {level, spin, fx})` → `DrawList`. A line-by-line port of `render.py` / `glyphs.py`, including Python's `round()` (half to even). No framework. |
| `draw.ts` | The draw list: opaque ops in 480×480 design space (circle, ellipse, rect, poly, line, glow, eye layer) plus the frame transform (spin, scale, tilt, shift). |
| `motion.ts` | `Motion`: tweens 150–400 ms, weights/ramps, blink, saccades, breathing, float, speaking layer, signature animations. Takes the time as an argument; reads no clock. |
| `pyrandom.ts` | `random.Random` bit for bit (MT19937, `uniform`, `randint`) and CPython 3.12 `hash(getstate())`, so the golden motion vectors replay exactly. The live face uses `Math.random`. |
| `svg.ts` | The only place that knows SVG. Glow = one hard-stop radial gradient; an eye = fills under a mask whose black parts are the lids. |
| `FaceView.tsx` | Paints frames with react-native-svg, AA on, at the controller's frame interval; stops in the background. |
| `controller.ts` | `FaceController`: `apply(FaceEvent)`, `setLink`, `setThermal`, `frame()`; caption, "PC offline" mark, fps. |
| `liveFace.ts` | The app-wide controller, subscribed to `nodeEvents` from app start (imported by `App.tsx`). |
| `gallery.tsx`, `galleryModel.ts`, `FacePreview.tsx` | Debug gallery of the 13 (auto 6 s, ‹ ›) and the preview modal (Settings → Mate node → Face preview). |
| `raster.ts`, `png.ts` | Test-only: AA-off rasteriser of a draw list and a PNG reader. |

## Rules it follows

- **Parity, not taste.** Numbers, rounding and draw order follow the Python. When the PC face changes, re-export and
  re-port (below); `parity.test.ts` and `motion.test.ts` say what moved.
- **Frame rate** (`app.py frame_fps`): 12 fps calm/away/sleep, 20 pensive, 30 otherwise. Lowered while the phone is
  hot: Android thermal `moderate` → at most 15 fps, `severe` and above → at most 6 fps (a decision of this card; the
  PC has no thermal state).
- **Link rules (§4.1)** are the channel's (`src/node/channel.ts`): age ≤ 120 s after skew, `bus_id` order, 120 s
  without a frame → `calm{offline}`, a stale expression → `calm{stale}`. The controller adds its own `bus_id`
  guard, shows the "PC offline" mark on `calm{offline}` / link `offline`, and clears it on the next frame or `live`.
- **Captions** come from the spec (`caption`), or the payload's `caption` when the PC sends one. Russian text is
  passed through unchanged.
- Nothing here touches the microphone or the camera.

## Refreshing the fixtures from the PC

```bash
cd /mnt/data/projects/Mate && /usr/bin/python3 scripts/face_export_for_node.py --out /tmp/face-export
cp /tmp/face-export/expressions.json   <hermes_phone>/apps/mobile/src/face/assets/expressions.json
cp /tmp/face-export/*.png              <hermes_phone>/apps/mobile/src/face/fixtures/golden/
cp /tmp/face-export/motion.json        <hermes_phone>/apps/mobile/src/face/fixtures/motion.json
```

The script re-executes itself with `PYTHONHASHSEED=0`; two runs are byte-identical.

## Tests

`npm test` runs `spec`, `pyrandom`, `parity` (A8: 13 stills vs the PC's PNGs, mean |d| ≤ 1.0 and ≤ 0.5 % of pixels
off by more than 24; pairwise distinct; non-empty), `motion` (261 samples of the golden vectors: tween, pose, 13
weights, fx incl. sparkles and rays, spin, blink, level), `svg`, `gallery`, `controller`.

`npm run face:svg-parity` (after `npm i --no-save @resvg/resvg-js`) renders the same SVG the phone paints with a real
SVG renderer, AA off, and applies the same limits. It is not in `npm test`: resvg is a native dev tool.

## Drawing technology (spike, MP-N4 step 1)

Candidates rendered the same `calm` frame and then all 13, AA off, against the PC PNGs (mean |d| / % of pixels > 24):

| | Headless in Node | AA switchable | Result (worst of 13, AA off) | Native deps added |
|---|---|---|---|---|
| react-native-svg (draw list → SVG, resvg as the headless renderer) | yes, resvg | `shape-rendering` | 0.82 / 0.34 | none (already in `package.json`) |
| Skia (CanvasKit, the engine of `@shopify/react-native-skia`) | yes, canvaskit-wasm | `setAntiAlias` | 0.83 / 0.33 | Skia (~MB per ABI) plus its peers `react-native-reanimated` ≥ 4 and `react-native-worklets` |
| Kotlin `Canvas` view in `hermes-background` | no (needs a device or Robolectric) | `Paint.isAntiAlias` | not rendered | new native view, a third drawing path |

Chosen: **react-native-svg**: the same parity as Skia, and no new native dependency. The draw list is the contract, so
swapping the surface for Skia later is one file (`FaceView`) if the phone's numbers demand it. Host cost of a frame
(draw list + SVG tree, Node, desktop CPU): 0.02–0.04 ms for 70–125 nodes. What is **not measured** is the phone: the
cost of react-native-svg updating ~80 nodes at 30 fps on the Pixel 7 (target ≥ 12 fps idle, ≥ 30 active at ≤ 15 % of
one core). Measure it with the preview modal open and `adb shell dumpsys cpuinfo`; if it is over budget, lower the
active fps in `controller.ts` first, then switch the surface.
