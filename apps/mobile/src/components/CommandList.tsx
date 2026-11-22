/**
 * The two pieces of the slash-command reference list: one row per command, one header per category.
 *
 * Presentational only — the screen owns the registry fetch, the `SectionList`, the clipboard and the
 * «Скопировано» toast. A row shows `/name argsHint · description` plus the alias and «destructive»
 * badges (spec: `2026-11-19-phone-commands-reference-design.md`); its subcommands, when the registry
 * lists any, are chips that copy `/name sub `.
 */
import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { AlertTriangle, Copy } from 'lucide-react-native';
import type { SlashCommand } from '../bridge/types';
import { subcommandInsertText } from '../commands/reference';
import { radii, spacing, type, weight, usePalette, useThemedStyles, type Palette } from '../theme';

export function CommandSectionHeader({ title, count }: { title: string; count: number }) {
  const styles = useThemedStyles(makeStyles);
  return (
    <View style={styles.sectionHeader}>
      <Text style={styles.category}>{title}</Text>
      <Text style={styles.categoryCount}>{count}</Text>
    </View>
  );
}

interface RowProps {
  command: SlashCommand;
  /** Position inside the section — the card's corners are rounded on its first and last row. */
  first: boolean;
  last: boolean;
  onCopy: (text: string, command: SlashCommand, sub?: string) => void;
}

export function CommandRow({ command, first, last, onCopy }: RowProps) {
  const styles = useThemedStyles(makeStyles);
  const colors = usePalette();
  return (
    <View style={[styles.row, first && styles.rowFirst, last && styles.rowLast]}>
      <Pressable
        onPress={() => onCopy(`/${command.name} `, command)}
        style={({ pressed }) => [styles.main, pressed && styles.pressed]}
        accessibilityRole="button"
        accessibilityLabel={`Скопировать /${command.name}`}
        testID={`command-${command.name}`}
      >
        <View style={styles.head}>
          <Text style={styles.name} numberOfLines={1}>
            /{command.name}
            {command.argsHint ? <Text style={styles.args}> {command.argsHint}</Text> : null}
          </Text>
          {command.destructive ? (
            <View style={[styles.badge, styles.dangerBadge]}>
              <AlertTriangle size={10} color={colors.dangerText} />
              <Text style={[styles.badgeText, styles.dangerText]}>destructive</Text>
            </View>
          ) : null}
          {command.aliases?.length ? (
            <View style={styles.badge}>
              <Text style={styles.badgeText}>alias {command.aliases.map((a) => `/${a}`).join(', ')}</Text>
            </View>
          ) : null}
          <Copy size={13} color={colors.muted} />
        </View>
        <Text style={styles.desc}>{command.description}</Text>
      </Pressable>
      {command.subcommands?.length ? (
        <View style={styles.subs}>
          {command.subcommands.map((sub) => (
            <Pressable
              key={sub}
              onPress={() => onCopy(subcommandInsertText(command, sub), command, sub)}
              style={({ pressed }) => [styles.sub, pressed && styles.pressed]}
              accessibilityRole="button"
              accessibilityLabel={`Скопировать /${command.name} ${sub}`}
              testID={`command-${command.name}-${sub}`}
            >
              <Text style={styles.subText}>{sub}</Text>
            </Pressable>
          ))}
        </View>
      ) : null}
    </View>
  );
}

const makeStyles = (colors: Palette) => StyleSheet.create({
  sectionHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.xxs,
    paddingTop: spacing.sm,
    paddingBottom: 6,
  },
  category: {
    fontSize: type.section,
    fontWeight: weight.semibold,
    color: colors.muted,
    textTransform: 'uppercase',
    letterSpacing: 0.6,
  },
  categoryCount: { fontSize: 12, color: colors.muted },
  row: {
    backgroundColor: colors.surface,
    borderLeftWidth: StyleSheet.hairlineWidth,
    borderRightWidth: StyleSheet.hairlineWidth,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
  },
  rowFirst: { borderTopLeftRadius: radii.md, borderTopRightRadius: radii.md },
  rowLast: {
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomLeftRadius: radii.md,
    borderBottomRightRadius: radii.md,
  },
  main: { gap: 2 },
  pressed: { opacity: 0.6 },
  head: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs, flexWrap: 'wrap' },
  name: { fontSize: type.body, fontWeight: weight.semibold, color: colors.text },
  args: { fontSize: type.meta, fontWeight: weight.regular, color: colors.muted },
  desc: { fontSize: type.meta, lineHeight: 18, color: colors.muted },
  badge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    backgroundColor: colors.surfaceMuted,
    borderRadius: radii.pill,
    paddingHorizontal: 6,
    paddingVertical: 2,
  },
  dangerBadge: { backgroundColor: colors.dangerSoft },
  badgeText: { fontSize: 11, color: colors.muted },
  dangerText: { fontWeight: weight.semibold, color: colors.dangerText },
  subs: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.xxs, marginTop: 6 },
  sub: {
    backgroundColor: colors.surfaceMuted,
    borderRadius: radii.pill,
    paddingHorizontal: spacing.xs,
    paddingVertical: 3,
  },
  subText: { fontSize: 12, color: colors.text },
});
