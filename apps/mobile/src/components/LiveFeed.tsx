import React, { useState } from 'react';
import { Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import { ChevronDown, ChevronRight, Zap } from 'lucide-react-native';
import type { LiveItem } from '../bridge/mirror';
import { radii, spacing, type, weight, usePalette, useThemedStyles, type Palette } from '../theme';

/**
 * What Hermes is doing right now: the gateway streams tool progress and stream previews as
 * `live.update`, which never reach state.db. Collapsed it shows the last few lines; a tap expands
 * the whole turn in order.
 */
export function LiveFeed({ items }: { items: LiveItem[] }) {
  const styles = useThemedStyles(makeStyles);
  const colors = usePalette();
  const [open, setOpen] = useState(false);
  const lines = items.filter((l) => l.text.trim());
  if (!lines.length) return null;
  const shown = open ? lines : lines.slice(-3);
  const label = open ? 'Свернуть' : `${lines.length} ${lines.length === 1 ? 'шаг' : 'шага'} · развернуть`;
  return (
    <Pressable style={styles.wrap} onPress={() => setOpen((v) => !v)} testID="live-feed">
      <View style={styles.head}>
        <Zap size={12} color={colors.accent} />
        <Text style={styles.title}>Что делает сейчас</Text>
        <View style={{ flex: 1 }} />
        {open ? <ChevronDown size={12} color={colors.muted} /> : <ChevronRight size={12} color={colors.muted} />}
        <Text style={styles.more}>{label}</Text>
      </View>
      {shown.map((l) => (
        <Text key={l.liveId} style={styles.line} numberOfLines={open ? 6 : 2}>
          {l.text.trim()}
        </Text>
      ))}
    </Pressable>
  );
}

const makeStyles = (colors: Palette) => StyleSheet.create({
  wrap: {
    marginHorizontal: spacing.sm,
    marginBottom: spacing.xxs,
    paddingHorizontal: spacing.xs,
    paddingVertical: 6,
    backgroundColor: colors.surface,
    borderRadius: radii.sm,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    gap: 2,
  },
  head: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  title: { fontSize: 11, color: colors.accent, fontWeight: weight.semibold },
  more: { fontSize: 10, color: colors.muted },
  line: {
    fontFamily: Platform.select({ ios: 'Menlo', default: 'monospace' }),
    fontSize: 11,
    color: colors.muted,
    lineHeight: 15,
  },
});
