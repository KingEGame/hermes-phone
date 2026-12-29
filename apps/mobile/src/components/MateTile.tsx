/**
 * «Mate» tile on Home: the face in miniature and what Mate is doing, in one line. Tap → the control panel (`MateScreen`).
 * The state is `useMateLive()` — the same source as the panel, so the two never disagree.
 */
import React, { useMemo } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useIsFocused } from '@react-navigation/native';
import { ChevronRight } from 'lucide-react-native';
import { FaceView, type FaceSource } from '../face/FaceView';
import { liveFace } from '../face/liveFace';
import { useMateLive } from '../node/useMateLive';
import type { MateKind } from '../node/view';
import { radii, spacing, type, weight, usePalette, useThemedStyles, type Palette } from '../theme';

export const TILE_FACE = 56;

/** The live face without its indicator strip: at this size the dots would cover it (the panel lists them instead). */
function tileSource(): FaceSource {
  const face = liveFace();
  return { frame: () => ({ ...face.frame(), indicators: null }) };
}

export function MateTile({ onPress }: { onPress: () => void }) {
  const styles = useThemedStyles(makeStyles);
  const colors = usePalette();
  const focused = useIsFocused();
  const live = useMateLive();
  const source = useMemo(tileSource, []);
  const tone: Record<MateKind, string> = {
    speaking: colors.accent,
    seeing: colors.accent,
    listening: colors.healthy,
    quiet: colors.muted,
    idle: colors.healthy,
    connecting: colors.degraded,
    offline: colors.down,
    off: colors.muted,
    paused: colors.degraded,
    attention: colors.down,
  };
  return (
    <Pressable
      onPress={onPress}
      style={({ pressed }) => [styles.tile, pressed && { opacity: 0.85 }]}
      accessibilityLabel={`Mate — ${live.status.line}`}
      testID="home-mate"
    >
      <View style={styles.face}>
        <FaceView source={source} size={TILE_FACE} caption={false} paused={!focused} />
      </View>
      <View style={styles.body}>
        <Text style={styles.title}>Mate</Text>
        <View style={styles.lineRow}>
          <View style={[styles.dot, { backgroundColor: tone[live.status.kind] }]} />
          <Text style={styles.line} numberOfLines={1} testID="home-mate-line">
            {live.status.line}
          </Text>
        </View>
      </View>
      <ChevronRight size={18} color={colors.muted} />
    </Pressable>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    tile: {
      marginHorizontal: spacing.md,
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.md,
      backgroundColor: colors.surface,
      borderRadius: radii.md,
      padding: spacing.sm,
    },
    face: { width: TILE_FACE, height: TILE_FACE, borderRadius: radii.sm, overflow: 'hidden' },
    body: { flex: 1, gap: 2 },
    title: { fontSize: type.sub, fontWeight: weight.semibold, color: colors.text },
    lineRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
    dot: { width: 8, height: 8, borderRadius: 4 },
    line: { flexShrink: 1, fontSize: type.meta, color: colors.muted },
  });
