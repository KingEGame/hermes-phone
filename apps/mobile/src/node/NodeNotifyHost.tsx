/**
 * The in-app face of Mate's messages: a toast for a `tell`, a card with one button per option for an `ask`
 * (§3.6). Pure presentation over `CardState` — `NodeProvider` owns the state and the answers.
 */
import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { cardTitle, type CardState } from './view';
import { radii, spacing, type, weight, useThemedStyles, type Palette } from '../theme';

interface Props {
  cards: CardState;
  onAnswer: (questionId: string, choice: string) => void;
  onDismissToast: (id: string) => void;
}

export function NodeNotifyHost({ cards, onAnswer, onDismissToast }: Props) {
  const styles = useThemedStyles(makeStyles);
  const insets = useSafeAreaInsets();
  if (!cards.toasts.length && !cards.asks.length) return null;
  return (
    <View pointerEvents="box-none" style={[styles.host, { top: insets.top + spacing.xs }]}>
      {cards.asks.map((c) => (
        <View key={c.questionId} style={[styles.card, c.urgent && styles.urgent]} testID={`node-ask-${c.questionId}`}>
          <Text style={styles.title}>{cardTitle(c.urgent)}</Text>
          <Text style={styles.text}>{c.text}</Text>
          <View style={styles.options}>
            {c.options.map((o) => (
              <Pressable key={o} style={styles.option} onPress={() => onAnswer(c.questionId, o)} accessibilityRole="button">
                <Text style={styles.optionText}>{o}</Text>
              </Pressable>
            ))}
          </View>
        </View>
      ))}
      {cards.toasts.map((t) => (
        <Pressable key={t.id} style={[styles.card, t.urgent && styles.urgent]} onPress={() => onDismissToast(t.id)} testID={`node-toast-${t.id}`}>
          <Text style={styles.title}>{cardTitle(t.urgent)}</Text>
          <Text style={styles.text}>{t.text}</Text>
        </Pressable>
      ))}
    </View>
  );
}

const makeStyles = (colors: Palette) => StyleSheet.create({
  host: { position: 'absolute', left: spacing.sm, right: spacing.sm, gap: spacing.xs, zIndex: 50, elevation: 50 },
  card: {
    backgroundColor: colors.surface,
    borderRadius: radii.md,
    padding: spacing.md,
    gap: spacing.xs,
    borderWidth: 1,
    borderColor: colors.border,
    shadowColor: '#000',
    shadowOpacity: 0.15,
    shadowRadius: 8,
    elevation: 6,
  },
  urgent: { borderColor: colors.danger },
  title: { fontSize: type.meta, color: colors.muted, fontWeight: weight.semibold },
  text: { fontSize: type.body, color: colors.text, lineHeight: 22 },
  options: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.xs, marginTop: spacing.xxs },
  option: {
    minHeight: 44,
    paddingHorizontal: spacing.md,
    borderRadius: radii.pill,
    backgroundColor: colors.accentSoft,
    alignItems: 'center',
    justifyContent: 'center',
  },
  optionText: { fontSize: type.body, color: colors.accent, fontWeight: weight.semibold },
});
