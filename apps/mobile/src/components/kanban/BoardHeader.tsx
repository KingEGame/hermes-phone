/**
 * Top of «Задачи»: which board is open, the board switcher and the manual refresh.
 *
 * Boards come from the PC's own board list; the active one is whichever the response named (the
 * dispatcher's `kanban/current` when the user has not picked another). The switcher is a chip row,
 * not a native dropdown: one tap instead of two on a phone, and it shows every board at once.
 */
import React from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { RefreshCw } from 'lucide-react-native';
import type { KanbanBoard } from '../../bridge/types';
import { radii, spacing, type, weight, usePalette, useThemedStyles, type Palette } from '../../theme';

interface Props {
  boards: KanbanBoard[];
  /** Slug the PC resolved; null while nothing is open yet. */
  active: string | null;
  /** Cards on the whole board (archived excluded). */
  total: number;
  refreshing: boolean;
  onPick: (slug: string) => void;
  onRefresh: () => void;
}

export function BoardHeader({ boards, active, total, refreshing, onPick, onRefresh }: Props) {
  const styles = useThemedStyles(makeStyles);
  const colors = usePalette();
  const activeBoard = boards.find((b) => b.slug === active);
  const lead = active
    ? `${total} ${total === 1 ? 'card' : 'cards'} on “${activeBoard?.name ?? active}”. `
      + 'Read-only: work is started and finished on the PC.'
    : 'Task boards live on the PC. Nothing here can change them.';

  return (
    <View style={styles.top}>
      <View style={styles.topRow}>
        <Text style={styles.lead}>{lead}</Text>
        <Pressable
          onPress={onRefresh}
          disabled={refreshing}
          hitSlop={8}
          style={[styles.refreshButton, refreshing && styles.refreshBusy]}
          testID="kanban-refresh"
        >
          <RefreshCw size={18} color={colors.accent} />
        </Pressable>
      </View>

      {boards.length > 1 ? (
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.chips}>
          {boards.map((b) => {
            const isActive = b.slug === active;
            return (
              <Pressable
                key={b.slug}
                onPress={() => onPick(b.slug)}
                style={[styles.chip, isActive && styles.chipActive]}
                testID={`kanban-board-${b.slug}`}
              >
                <Text style={[styles.chipText, isActive && styles.chipTextActive]} numberOfLines={1}>
                  {b.name}
                </Text>
                <Text style={[styles.chipCount, isActive && styles.chipTextActive]}>{b.task_count}</Text>
              </Pressable>
            );
          })}
        </ScrollView>
      ) : null}
    </View>
  );
}

const makeStyles = (colors: Palette) => StyleSheet.create({
  top: { paddingHorizontal: spacing.md, paddingTop: spacing.md, gap: spacing.sm },
  topRow: { flexDirection: 'row', alignItems: 'flex-start', gap: spacing.sm },
  lead: { flex: 1, fontSize: type.meta, color: colors.muted, lineHeight: 18 },
  refreshButton: {
    width: 36,
    height: 36,
    borderRadius: radii.pill,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
  },
  refreshBusy: { opacity: 0.5 },
  chips: { gap: spacing.xs, paddingVertical: spacing.xxs },
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: spacing.sm,
    minHeight: 36,
    borderRadius: radii.pill,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
  },
  chipActive: { backgroundColor: colors.accent, borderColor: colors.accent },
  chipText: { maxWidth: 180, fontSize: type.meta, color: colors.text, fontWeight: weight.semibold },
  chipCount: { fontSize: 12, color: colors.muted },
  chipTextActive: { color: colors.accentText },
});
