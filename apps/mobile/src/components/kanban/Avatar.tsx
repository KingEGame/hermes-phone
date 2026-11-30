/**
 * Profile avatar — initials on a soft tint of the profile's own hue (desktop `Avatar` in `ui.tsx`).
 * The hue is derived from the name exactly as on the desktop, so a profile reads the same colour on
 * both; the default/empty profile is neutral.
 */
import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { initials, profileColor } from '../../kanban/board';
import { usePalette } from '../../theme';

interface Props {
  name: string;
  size?: number;
}

export function Avatar({ name, size = 18 }: Props) {
  const palette = usePalette();
  const tint = profileColor(name);
  return (
    <View
      style={[
        styles.disc,
        { width: size, height: size, borderRadius: size / 2, backgroundColor: tint?.soft ?? palette.surfaceMuted },
      ]}
      accessibilityLabel={name}
    >
      <Text style={[styles.glyph, { fontSize: Math.max(8, Math.round(size * 0.45)), color: tint?.fg ?? palette.muted }]}>
        {initials(name)}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  disc: { alignItems: 'center', justifyContent: 'center' },
  glyph: { fontWeight: '600', includeFontPadding: false },
});
