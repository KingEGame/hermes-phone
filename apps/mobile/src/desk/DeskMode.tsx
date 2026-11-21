/**
 * The desk screen (MP-N5): the face, full screen, immersive, for a phone that stays on the desk.
 *
 * Everything it decides is in the pure modules (`screenMode`, `dim`, `drift`, `schedule`) through `liveDesk`; this
 * file only applies the result: the face (drifted, dimmed or not drawn), the black overlay, the keep-awake while
 * charging, the window brightness and the immersive bars. One clock tick a second, and a touch wakes the screen.
 */
import React, { useEffect, useRef, useState } from 'react';
import { Pressable, StatusBar, StyleSheet, useWindowDimensions, View } from 'react-native';
import { activateKeepAwakeAsync, deactivateKeepAwake } from 'expo-keep-awake';
import { HermesBackground } from '../../modules/hermes-background';
import { CAPTION_H, FaceView } from '../face/FaceView';
import { liveFace } from '../face/liveFace';
import { overlayAlpha } from './dim';
import { driftOffset, driftStep } from './drift';
import { liveDesk, type DeskView } from './liveDesk';

export const DESK_TICK_MS = 1000;
const KEEP_AWAKE_TAG = 'hermes-desk';

function sameView(a: DeskView | null, b: DeskView): boolean {
  return (
    a !== null &&
    a.mode === b.mode &&
    a.level === b.level &&
    a.reason === b.reason &&
    a.pixel === b.pixel &&
    a.fpsCap === b.fpsCap &&
    a.quiet === b.quiet
  );
}

export function DeskMode({ onExit }: { onExit?: () => void }) {
  const { width, height } = useWindowDimensions();
  const live = liveFace();
  const [view, setView] = useState<DeskView | null>(null);
  const [offset, setOffset] = useState({ dx: 0, dy: 0 });
  const [charging, setCharging] = useState(false);
  const startMs = useRef(Date.now());
  /** Whether the native side took the window brightness (else the overlay carries the level). */
  const hardware = useRef(false);
  const lastLevel = useRef<number | null>(null);
  const tickRef = useRef<() => void>(() => {});

  const caption = liveDesk.getConfig().face.caption;
  const drift = liveDesk.getConfig().desk.drift_px;
  const faceSize = Math.max(0, Math.min(width, height - (caption ? CAPTION_H : 0)) - 2 * drift);

  // Immersive on screen; the system bars come back when the desk leaves the screen.
  useEffect(() => {
    hardware.current = HermesBackground.setDesk(true, -1);
    liveDesk.wake(Date.now());
    startMs.current = Date.now();
    tickRef.current();
    const timer = setInterval(() => tickRef.current(), DESK_TICK_MS);
    return () => {
      clearInterval(timer);
      HermesBackground.setDesk(false, -1);
      live.setFpsCap(null);
      liveDesk.stop();
    };
  }, [live]);

  tickRef.current = () => {
    const now = Date.now();
    const snap = HermesBackground.nodeStatus();
    const tempC = snap?.battery?.tempC ?? null;
    setCharging(snap?.battery?.charging === true);
    const v = liveDesk.evaluate(now, { tempC, expression: live.expression });
    live.setFpsCap(v.fpsCap);
    setView((prev) => (sameView(prev, v) ? prev : v));
    const cfg = liveDesk.getConfig().desk;
    const off = driftOffset(driftStep((now - startMs.current) / 1000, cfg.drift_period_s), cfg.drift_px);
    setOffset((prev) => (prev.dx === off.dx && prev.dy === off.dy ? prev : off));
    if (lastLevel.current !== v.level) {
      lastLevel.current = v.level;
      const ok = HermesBackground.setDesk(true, v.mode === 'off' ? 0 : v.level);
      if (ok) hardware.current = true;
    }
  };

  // Keep the screen awake while it is charging and showing the face.
  const keepAwake = charging && view !== null && view.mode !== 'off';
  useEffect(() => {
    if (!keepAwake) return;
    void activateKeepAwakeAsync(KEEP_AWAKE_TAG);
    return () => {
      deactivateKeepAwake(KEEP_AWAKE_TAG);
    };
  }, [keepAwake]);

  const mode = view?.mode ?? 'off';
  const alpha = view ? overlayAlpha(view.pixel, view.level, hardware.current) : 1;

  return (
    <Pressable
      style={styles.root}
      onPress={() => {
        liveDesk.wake(Date.now());
        tickRef.current();
      }}
      onLongPress={onExit}
      delayLongPress={800}
      testID="desk-root"
    >
      <StatusBar hidden />
      {mode !== 'off' ? (
        <View style={styles.stage} pointerEvents="none">
          <View style={{ transform: [{ translateX: offset.dx }, { translateY: offset.dy }] }} testID="desk-face">
            <FaceView source={live} size={faceSize} caption={caption} />
          </View>
        </View>
      ) : null}
      <View style={[StyleSheet.absoluteFill, styles.dim, { opacity: alpha }]} pointerEvents="none" testID="desk-dim" />
    </Pressable>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: '#000000' },
  stage: { ...StyleSheet.absoluteFill, alignItems: 'center', justifyContent: 'center', overflow: 'hidden' },
  dim: { backgroundColor: '#000000' },
});
