/**
 * One status column: a header (tone dot, label, whole-board count) and its cards.
 *
 * The column scrolls on its own so the horizontal board and the vertical list do not fight; the
 * pull-to-refresh lives here because this is the surface the thumb is already on.
 */
import React from 'react';
import { RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';
import type { KanbanTask } from '../../bridge/types';
import { statusTone, type KanbanColumn, type KanbanTone } from '../../kanban/format';
import { TaskCard } from './TaskCard';
import { radii, spacing, type, weight, usePalette, useThemedStyles, type Palette } from '../../theme';

export const COLUMN_WIDTH = 264;

const toneMap = (colors: Palette): Record<KanbanTone, { bg: string; fg: string }> => ({
  running: { bg: colors.accentSoft, fg: colors.successText },
  blocked: { bg: colors.dangerSoft, fg: colors.dangerText },
  attention: { bg: colors.warnSoft, fg: colors.warnText },
  done: { bg: colors.successSoft, fg: colors.successText },
  neutral: { bg: colors.surfaceMuted, fg: colors.muted },
});

interface Props {
  column: KanbanColumn;
  now: number;
  refreshing: boolean;
  onRefresh: () => void;
  onOpen: (task: KanbanTask) => void;
}

export function Column({ column, now, refreshing, onRefresh, onOpen }: Props) {
  const styles = useThemedStyles(makeStyles);
  const colors = usePalette();
  const tone = toneMap(colors)[statusTone(column.status)];

  return (
    <View style={styles.column} testID={`kanban-column-${column.status}`}>
      <View style={styles.head}>
        <View style={[styles.dot, { backgroundColor: tone.fg }]} />
        <Text style={styles.title}>{column.label}</Text>
        <Text style={styles.count}>{column.total}</Text>
      </View>

      <ScrollView
        contentContainerStyle={styles.body}
        showsVerticalScrollIndicator={false}
        refreshControl={
          <RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={colors.accent} />
        }
      >
        {column.tasks.length === 0 ? <Text style={styles.empty}>No cards</Text> : null}
        {column.tasks.map((task) => (
          <TaskCard key={task.id} task={task} now={now} onOpen={onOpen} />
        ))}
      </ScrollView>
    </View>
  );
}

const makeStyles = (colors: Palette) => StyleSheet.create({
  column: { width: COLUMN_WIDTH, backgroundColor: colors.surfaceRaised, borderRadius: radii.md, overflow: 'hidden' },
  head: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs,
  },
  dot: { width: 8, height: 8, borderRadius: 4 },
  title: { flex: 1, fontSize: type.meta, color: colors.text, fontWeight: weight.semibold },
  count: { fontSize: 12, color: colors.muted },
  body: { padding: spacing.xs, gap: spacing.xs, paddingBottom: spacing.md, flexGrow: 1 },
  empty: { color: colors.muted, fontSize: type.meta, padding: spacing.xs },
});
