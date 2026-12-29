/**
 * A bottom sheet with a short list of choices — the phone's stand-in for the desktop's dropdown menus
 * (status menu, card actions). A tap outside or the back button closes it without choosing.
 */
import React from 'react';
import { Modal, Pressable, StyleSheet, Text, View } from 'react-native';
import { Check } from 'lucide-react-native';
import { radii, spacing, type, weight, usePalette, useThemedStyles, type Palette } from '../../theme';

export interface Option {
  key: string;
  label: string;
  /** A coloured dot before the label (the column's tone). */
  dot?: string;
  checked?: boolean;
  danger?: boolean;
  /** A line under the label. */
  hint?: string;
}

interface Props {
  visible: boolean;
  title?: string;
  options: Option[];
  onPick: (key: string) => void;
  onClose: () => void;
  testID?: string;
}

export function OptionSheet({ visible, title, options, onPick, onClose, testID }: Props) {
  const styles = useThemedStyles(makeStyles);
  const colors = usePalette();
  return (
    <Modal visible={visible} animationType="fade" transparent onRequestClose={onClose}>
      <Pressable style={styles.backdrop} onPress={onClose} accessibilityLabel="Закрыть">
        <Pressable style={styles.sheet} onPress={() => undefined} testID={testID}>
          {title ? <Text style={styles.title}>{title}</Text> : null}
          {options.map((option) => (
            <Pressable
              key={option.key}
              onPress={() => onPick(option.key)}
              style={({ pressed }) => [styles.row, pressed && styles.pressed]}
              accessibilityRole="button"
              accessibilityState={{ selected: Boolean(option.checked) }}
              testID={`${testID ?? 'option'}-${option.key}`}
            >
              {option.dot ? <View style={[styles.dot, { backgroundColor: option.dot }]} /> : null}
              <View style={styles.labels}>
                <Text style={[styles.label, option.danger && { color: colors.dangerText }]}>{option.label}</Text>
                {option.hint ? <Text style={styles.hint}>{option.hint}</Text> : null}
              </View>
              {option.checked ? <Check size={16} color={colors.accent} /> : null}
            </Pressable>
          ))}
        </Pressable>
      </Pressable>
    </Modal>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    backdrop: { flex: 1, backgroundColor: colors.scrim, justifyContent: 'flex-end' },
    sheet: {
      backgroundColor: colors.surface,
      borderTopLeftRadius: radii.lg,
      borderTopRightRadius: radii.lg,
      paddingTop: spacing.sm,
      paddingBottom: spacing.lg,
      paddingHorizontal: spacing.xs,
    },
    title: {
      fontSize: type.section,
      color: colors.muted,
      fontWeight: weight.semibold,
      textTransform: 'uppercase',
      paddingHorizontal: spacing.sm,
      paddingBottom: spacing.xs,
    },
    row: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, minHeight: 48, paddingHorizontal: spacing.sm, borderRadius: radii.sm },
    pressed: { backgroundColor: colors.surfaceMuted },
    dot: { width: 8, height: 8, borderRadius: 4 },
    labels: { flex: 1, gap: 2 },
    label: { fontSize: type.body, color: colors.text },
    hint: { fontSize: 12, color: colors.muted, lineHeight: 16 },
  });
