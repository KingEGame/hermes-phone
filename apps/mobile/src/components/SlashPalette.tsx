import React, { useMemo } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import type { SlashCommand } from '../bridge/types';
import { matchCommands, parseDraft } from '../chat/slash';
import { radii, spacing, type, weight, usePalette, useThemedStyles, type Palette } from '../theme';

interface Props {
  draft: string;
  commands: SlashCommand[];
  onPick: (nextDraft: string, command: SlashCommand) => void;
}

/**
 * What you get when you type `/` — the gateway's own command registry, so the phone offers exactly
 * what the desktop composer offers. With `"/model "` typed, the command's subcommands are offered.
 */
export function SlashPalette({ draft, commands, onPick }: Props) {
  const styles = useThemedStyles(makeStyles);
  const colors = usePalette();
  const parsed = useMemo(() => parseDraft(draft), [draft]);
  const rows = useMemo(() => matchCommands(commands, parsed), [commands, parsed]);
  if (!parsed || !rows.length) return null;
  return (
    <View style={styles.wrap} testID="slash-palette">
      <ScrollView keyboardShouldPersistTaps="handled" style={styles.scroll}>
        {rows.map((row) => (
          <Pressable
            key={`${row.command.name}:${row.insert}`}
            style={({ pressed }) => [styles.row, pressed && { backgroundColor: colors.surfaceMuted }]}
            onPress={() => onPick(row.insert, row.command)}
            testID={`slash-${row.command.name}${row.sub ? `-${row.sub}` : ''}`}
          >
            <Text style={styles.name} numberOfLines={1}>
              /{row.command.name}
              {row.sub ? ` ${row.sub}` : row.command.argsHint ? ` ${row.command.argsHint}` : ''}
            </Text>
            <Text style={styles.desc} numberOfLines={1}>
              {row.sub ? `→ ${row.sub}` : row.command.description}
            </Text>
          </Pressable>
        ))}
      </ScrollView>
    </View>
  );
}

const makeStyles = (colors: Palette) => StyleSheet.create({
  wrap: {
    maxHeight: 232,
    backgroundColor: colors.surface,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.border,
  },
  scroll: { paddingVertical: 2 },
  row: { paddingHorizontal: spacing.md, paddingVertical: 7, gap: 1, borderRadius: radii.sm },
  name: { fontSize: type.meta, fontWeight: weight.semibold, color: colors.text },
  desc: { fontSize: 12, color: colors.muted },
});
