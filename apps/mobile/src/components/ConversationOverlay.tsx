import React, { useEffect, useMemo, useRef } from 'react';
import { Animated, Easing, Pressable, StyleSheet, Text, View } from 'react-native';
import { Mic, PhoneOff, Sparkles, Volume2 } from 'lucide-react-native';
import { PHASE_LABEL, type ConversationPhase, type ConversationState } from '../chat/conversation';
import { radii, spacing, type, weight, usePalette, useThemedStyles, type Palette } from '../theme';

/**
 * «Разговор» — the screen the dialogue happens on. One pulsing ring says what the phone is doing
 * («слушаю» / «думаю» / «говорю»), the last thing it heard stays under it, and the only control is
 * «Выйти из разговора»: everything else is voice.
 */

const makeRing = (
  colors: Palette,
): Record<Exclude<ConversationPhase, 'idle'>, { color: string; ms: number; icon: typeof Mic }> => ({
  listening: { color: colors.accent, ms: 2200, icon: Mic },
  // Amber only while Hermes is the one busy: the colour says "not your turn yet".
  thinking: { color: colors.warn, ms: 1200, icon: Sparkles },
  // Back to the calm accent for speech — same voice as the user's own turns, faster pulse.
  speaking: { color: colors.accent, ms: 1600, icon: Volume2 },
});

export function ConversationOverlay({
  state,
  onExit,
}: {
  state: ConversationState;
  onExit: () => void;
}) {
  const styles = useThemedStyles(makeStyles);
  const colors = usePalette();
  const phase = state.phase;
  const rings = makeRing(colors);
  const ring = phase === 'idle' ? rings.listening : rings[phase];
  const pulse = useRef(new Animated.Value(0)).current;

  // One pulse per phase: the tempo tells «думаю» from «слушаю» without reading anything.
  useEffect(() => {
    pulse.setValue(0);
    const loop = Animated.loop(
      Animated.timing(pulse, {
        toValue: 1,
        duration: ring.ms,
        easing: Easing.out(Easing.ease),
        useNativeDriver: true,
      }),
    );
    loop.start();
    return () => loop.stop();
  }, [pulse, ring.ms, phase]);

  const scale = useMemo(() => pulse.interpolate({ inputRange: [0, 1], outputRange: [1, 1.45] }), [pulse]);
  const opacity = useMemo(() => pulse.interpolate({ inputRange: [0, 1], outputRange: [0.55, 0] }), [pulse]);
  const Icon = ring.icon;

  return (
    <View style={styles.root} testID="conversation-overlay">
      <Text style={styles.caption}>Разговор</Text>

      <View style={styles.stage}>
        <Animated.View
          style={[styles.pulse, { borderColor: ring.color, opacity, transform: [{ scale }] }]}
        />
        <View style={[styles.core, { backgroundColor: ring.color }]}>
          <Icon size={30} color={colors.onDark} />
        </View>
      </View>

      <Text style={styles.status} testID="conversation-status">
        {PHASE_LABEL[phase]}
      </Text>

      {state.lastHeard ? (
        <Text style={styles.heard} numberOfLines={3}>
          «{state.lastHeard}»
        </Text>
      ) : null}
      {state.note ? (
        <Text style={styles.note} numberOfLines={3} testID="conversation-note">
          {state.note}
        </Text>
      ) : null}

      <Pressable style={styles.exit} onPress={onExit} testID="conversation-exit" accessibilityLabel="Выйти из разговора">
        <PhoneOff size={16} color={colors.danger} />
        <Text style={styles.exitText}>Выйти из разговора</Text>
      </Pressable>
    </View>
  );
}

const makeStyles = (colors: Palette) => StyleSheet.create({
  root: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: 'rgba(20,22,25,0.96)',
    alignItems: 'center',
    justifyContent: 'center',
    padding: spacing.lg,
    gap: spacing.sm,
  },
  caption: {
    position: 'absolute',
    top: spacing.xxl,
    fontSize: type.section,
    color: 'rgba(255,255,255,0.6)',
    fontWeight: weight.semibold,
    textTransform: 'uppercase',
    letterSpacing: 1,
  },
  stage: { width: 220, height: 220, alignItems: 'center', justifyContent: 'center' },
  pulse: {
    position: 'absolute',
    width: 180,
    height: 180,
    borderRadius: 90,
    borderWidth: 2,
  },
  core: {
    width: 104,
    height: 104,
    borderRadius: 52,
    alignItems: 'center',
    justifyContent: 'center',
  },
  status: { fontSize: type.title, color: '#ffffff', fontWeight: weight.semibold },
  heard: {
    fontSize: type.body,
    color: 'rgba(255,255,255,0.8)',
    textAlign: 'center',
    lineHeight: 24,
    maxWidth: 300,
  },
  note: { fontSize: type.meta, color: 'rgba(255,255,255,0.6)', textAlign: 'center', maxWidth: 300 },
  exit: {
    position: 'absolute',
    bottom: spacing.xl,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    minHeight: 48,
    paddingHorizontal: spacing.lg,
    borderRadius: radii.pill,
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.25)',
    backgroundColor: 'rgba(255,255,255,0.08)',
  },
  exitText: { fontSize: type.body, color: '#ffffff', fontWeight: weight.semibold },
});
