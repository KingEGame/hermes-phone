/**
 * Desktop `Callout`: a tinted advisory panel — the tone at ~7 % behind the body, a 2 px rule of the
 * tone on the left, and an icon + title row in the tone. Used for the diagnostics and for the
 * «ready, but nobody will run it» warning, so both read the same.
 */
import React, { type ReactNode } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { TriangleAlert } from 'lucide-react-native';
import { spacing } from '../../theme';

interface Props {
  tone: string;
  title: string;
  children?: ReactNode;
  testID?: string;
}

export function Callout({ tone, title, children, testID }: Props) {
  return (
    <View style={[styles.box, { backgroundColor: `${tone}12`, borderLeftColor: tone }]} testID={testID}>
      <View style={styles.head}>
        <TriangleAlert size={14} color={tone} style={styles.icon} />
        <Text style={[styles.title, { color: tone }]}>{title}</Text>
      </View>
      {children}
    </View>
  );
}

const styles = StyleSheet.create({
  box: { borderLeftWidth: 2, borderRadius: 6, padding: spacing.sm, gap: spacing.xs },
  head: { flexDirection: 'row', alignItems: 'flex-start', gap: 6 },
  icon: { marginTop: 2 },
  title: { flex: 1, fontSize: 13, fontWeight: '600', lineHeight: 18 },
});
