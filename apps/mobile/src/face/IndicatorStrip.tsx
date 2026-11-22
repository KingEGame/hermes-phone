/**
 * The indicator strip (MP-N16, voice spec §6.3): a mic glyph, a camera glyph and a one-line caption in the corner of the
 * face. It is drawn INSIDE the face's box, so on the desk it moves with the burn-in drift (MP-N5) and burns in nowhere.
 * It does not look at config: `face.caption: false` hides the caption strip under the face, never these dots — the owner
 * must always see whether the microphone and the camera are open.
 *
 * Pure view of an `IndicatorView` (everything it needs is decided in `src/node/indicators.ts`, tested there).
 * dim = open and quiet, bright = open and the owner is talking, struck = off; a pulse enlarges the glyph for a moment.
 */
import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { Camera, CameraOff, Mic, MicOff } from 'lucide-react-native';
import type { GlyphState, IndicatorView } from '../node/indicators';

const DIM = 'rgba(200, 205, 215, 0.38)';
const BRIGHT = 'rgb(130, 224, 170)';
const STRUCK = 'rgba(224, 150, 150, 0.85)';
const CAPTION = 'rgba(200, 205, 215, 0.62)';

export function glyphColour(g: GlyphState): string {
  return g === 'bright' ? BRIGHT : g === 'struck' ? STRUCK : DIM;
}

function Glyph({ kind, state, pulse, px, testID }: { kind: 'mic' | 'camera'; state: GlyphState; pulse: boolean; px: number; testID: string }) {
  if (state === 'hidden') return null;
  const colour = pulse ? BRIGHT : glyphColour(state);
  const size = pulse ? Math.round(px * 1.35) : px;
  const struck = state === 'struck';
  const Icon = kind === 'mic' ? (struck ? MicOff : Mic) : struck ? CameraOff : Camera;
  return (
    <View style={{ width: Math.round(px * 1.35), height: Math.round(px * 1.35), alignItems: 'center', justifyContent: 'center' }} testID={testID}>
      <Icon size={size} color={colour} strokeWidth={2} />
    </View>
  );
}

/** `faceSize` is the side of the face square in dp: the glyphs scale with it (a phone in the hand and a desk screen). */
export function IndicatorStrip({ view, faceSize }: { view: IndicatorView; faceSize: number }) {
  const px = Math.max(14, Math.round(faceSize * 0.06));
  const showAny = view.mic !== 'hidden' || view.camera !== 'hidden';
  if (!showAny) return null;
  return (
    <View style={styles.strip} pointerEvents="none" testID="face-indicators">
      <View style={styles.glyphs}>
        <Glyph kind="mic" state={view.mic} pulse={view.pulse.mic} px={px} testID="indicator-mic" />
        <Glyph kind="camera" state={view.camera} pulse={view.pulse.camera} px={px} testID="indicator-camera" />
      </View>
      {view.caption ? (
        <Text style={[styles.caption, { fontSize: Math.max(11, Math.round(faceSize * 0.034)) }]} numberOfLines={1} testID="indicator-caption">
          {view.caption}
        </Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  strip: { position: 'absolute', top: 8, right: 8, alignItems: 'flex-end', maxWidth: '60%' },
  glyphs: { flexDirection: 'row', gap: 6, alignItems: 'center' },
  caption: { color: CAPTION, marginTop: 2 },
});
