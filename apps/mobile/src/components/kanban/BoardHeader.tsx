/**
 * Top of «Задачи» (desktop page header): the title with the board's card count, the lanes-by-profile
 * switch, the manual refresh, and below it the board switcher.
 *
 * Boards come from the PC's own board list; the active one is whichever the response named (the
 * dispatcher's `kanban/current` when the user has not picked another). The switcher is a chip row,
 * not a native dropdown: one tap instead of two on a phone, and it shows every board at once.
 */
import React from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { RefreshCw, Users } from 'lucide-react-native';
import type { KanbanBoard } from '../../bridge/types';
import { ru } from '../../kanban/i18n';
import { radii, spacing, type, weight, usePalette, useThemedStyles, type Palette } from '../../theme';

interface Props {
  boards: KanbanBoard[];
  /** Slug the PC resolved; null while nothing is open yet. */
  active: string | null;
  /** Cards on the whole board (archived excluded). */
  total: number;
  refreshing: boolean;
  /** «В работе» split by profile. */
  lanesByProfile: boolean;
  onToggleLanes: () => void;
  onPick: (slug: string) => void;
  onRefresh: () => void;
}

export function BoardHeader({ boards, active, total, refreshing, lanesByProfile, onToggleLanes, onPick, onRefresh }: Props) {
  const styles = useThemedStyles(makeStyles);
  const colors = usePalette();

  return (
    <View style={styles.top}>
      <View style={styles.topRow}>
        <Text style={styles.title}>{ru.title}</Text>
        {active ? (
          <View style={styles.pill} testID="kanban-total">
            <Text style={styles.pillText}>{ru.boardCount(total)}</Text>
          </View>
        ) : null}
        <View style={styles.spacer} />
        <Pressable
          onPress={onToggleLanes}
          hitSlop={8}
          accessibilityRole="switch"
          accessibilityState={{ checked: lanesByProfile }}
          accessibilityLabel={ru.groupRunning}
          style={[styles.round, lanesByProfile && styles.roundOn]}
          testID="kanban-lanes-toggle"
        >
          <Users size={18} color={lanesByProfile ? colors.accentText : colors.accent} />
        </Pressable>
        <Pressable
          onPress={onRefresh}
          disabled={refreshing}
          hitSlop={8}
          accessibilityLabel={ru.refresh}
          style={[styles.round, refreshing && styles.refreshBusy]}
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

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    top: { paddingHorizontal: spacing.md, paddingTop: spacing.sm, gap: spacing.xs },
    topRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
    title: { fontSize: 16, color: colors.text, fontWeight: weight.semibold },
    pill: {
      paddingHorizontal: 8,
      paddingVertical: 1,
      borderRadius: radii.pill,
      backgroundColor: colors.surfaceMuted,
    },
    pillText: { fontSize: 11, color: colors.muted, fontVariant: ['tabular-nums'] },
    spacer: { flex: 1 },
    round: {
      width: 36,
      height: 36,
      borderRadius: radii.pill,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: colors.surface,
      borderWidth: 1,
      borderColor: colors.border,
    },
    roundOn: { backgroundColor: colors.accent, borderColor: colors.accent },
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
