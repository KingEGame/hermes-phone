import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { spacing, type, usePalette, useThemedStyles, type Palette } from '../theme';

export type HealthDotLevel = 'healthy' | 'degraded' | 'down' | 'unknown';

interface Props {
  level: HealthDotLevel;
  onPress?: () => void;
  label?: string;
}

const dotColor = (colors: Palette): Record<HealthDotLevel, string> => ({
  healthy: colors.healthy,
  degraded: colors.degraded,
  down: colors.down,
  unknown: colors.muted,
});

export function HealthDot({ level, onPress, label }: Props) {
  const styles = useThemedStyles(makeStyles);
  const colors = usePalette();
  const content = (
    <View style={styles.row} accessibilityRole="button" accessibilityLabel={label ?? `Health ${level}`}>
      <View style={[styles.dot, { backgroundColor: dotColor(colors)[level] }]} />
      {label ? <Text style={styles.label}>{label}</Text> : null}
    </View>
  );

  if (onPress) {
    return (
      <Pressable onPress={onPress} hitSlop={8}>
        {content}
      </Pressable>
    );
  }
  return content;
}

const makeStyles = (colors: Palette) => StyleSheet.create({
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
  },
  dot: {
    width: 10,
    height: 10,
    borderRadius: 5,
  },
  label: {
    color: colors.muted,
    fontSize: type.meta,
  },
});
