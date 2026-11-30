/**
 * One status column (desktop `board.tsx` Column): a tone dot, the UPPERCASE label and a count; the
 * cards below it, with «В работе» optionally split into lanes by profile. An empty column folds into
 * a narrow rail — dot, sideways label, count — and a tap on the rail (or the header chevron)
 * flips it. Columns the dispatcher owns (review/running/scheduled) are never a place to drop a card
 * into, so they carry no «+»; the Триаж and К запуску columns do (what the PC can create from a phone
 * — see `canCreateIn`), and the board screen has a floating «+» as well.
 *
 * The column scrolls on its own so the horizontal board and the vertical list do not fight; the
 * pull-to-refresh lives here because this is the surface the thumb is already on.
 */
import React from 'react';
import { Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';
import { ChevronLeft, Plus } from 'lucide-react-native';
import type { KanbanTask } from '../../bridge/types';
import { canCreateIn } from '../../kanban/actions';
import { RAIL_WIDTH, UNASSIGNED_LANE, columnTone, runningLanes } from '../../kanban/board';
import { columnLabel, ru } from '../../kanban/i18n';
import { radii, spacing, usePalette, useThemedStyles, type Palette } from '../../theme';
import { Avatar } from './Avatar';
import { TaskCard } from './TaskCard';

interface Props {
  name: string;
  tasks: KanbanTask[];
  /** Count from the PC's whole board, so a filtered page still shows the real column size. */
  total: number;
  collapsed: boolean;
  onToggle: () => void;
  /** «Lanes by profile» for the running column. */
  lanes: boolean;
  width: number;
  nowSec: number;
  refreshing: boolean;
  onRefresh: () => void;
  onOpen: (task: KanbanTask) => void;
  /** The «+» in the header — only columns a card can be created in (`canCreateIn`) show it. */
  onCreate?: (column: string) => void;
}

export function Column({ name, tasks, total, collapsed, onToggle, lanes, width, nowSec, refreshing, onRefresh, onOpen, onCreate }: Props) {
  const styles = useThemedStyles(makeStyles);
  const colors = usePalette();
  const tone = columnTone(name, colors.muted);
  const label = columnLabel(name);

  if (collapsed) {
    // Sideways label: RN has no `writing-mode`, so a box of the label's length is rotated and the
    // wrapper reserves the room the rotated text really takes.
    const labelLength = Math.max(24, label.length * 8 + 4);
    return (
      <Pressable
        onPress={onToggle}
        accessibilityRole="button"
        accessibilityLabel={ru.expand(label)}
        style={[styles.rail, { width: RAIL_WIDTH }]}
        testID={`kanban-column-${name}`}
      >
        <View style={styles.railDotRow}>
          <View style={[styles.dot, { backgroundColor: tone }]} />
        </View>
        <View style={{ width: 16, height: labelLength }}>
          <Text
            numberOfLines={1}
            style={[
              styles.railLabel,
              { width: labelLength, left: 8 - labelLength / 2, top: labelLength / 2 - 8 },
            ]}
          >
            {label}
          </Text>
        </View>
        {total > 0 ? <Text style={styles.count}>{total}</Text> : null}
      </Pressable>
    );
  }

  const grouped = runningLanes(name, tasks, lanes);
  const showAdd = Boolean(onCreate) && canCreateIn(name);
  const card = (task: KanbanTask) => <TaskCard key={task.id} task={task} tone={tone} nowSec={nowSec} onOpen={onOpen} />;

  return (
    <View style={[styles.column, { width }]} testID={`kanban-column-${name}`}>
      <View style={styles.head}>
        <View style={[styles.dot, { backgroundColor: tone }]} />
        <Text style={styles.title} numberOfLines={1}>
          {label}
        </Text>
        <Text style={styles.count}>{total}</Text>
        {showAdd ? (
          <Pressable
            onPress={() => onCreate?.(name)}
            hitSlop={8}
            accessibilityRole="button"
            accessibilityLabel={ru.newTaskIn(label)}
            style={styles.add}
            testID={`kanban-add-${name}`}
          >
            <Plus size={16} color={colors.muted} />
          </Pressable>
        ) : null}
        <Pressable
          onPress={onToggle}
          hitSlop={10}
          accessibilityRole="button"
          accessibilityLabel={ru.collapse(label)}
          style={[styles.fold, showAdd && styles.foldNext]}
          testID={`kanban-fold-${name}`}
        >
          <ChevronLeft size={16} color={colors.muted} />
        </Pressable>
      </View>

      <ScrollView
        contentContainerStyle={styles.body}
        showsVerticalScrollIndicator={false}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={colors.accent} />}
      >
        {tasks.length === 0 ? <Text style={styles.empty}>{ru.empty}</Text> : null}
        {grouped
          ? grouped.map(([assignee, group]) => (
              <View key={assignee} style={styles.lane} testID={`kanban-lane-${assignee}`}>
                <View style={styles.laneHead}>
                  {assignee !== UNASSIGNED_LANE ? <Avatar name={assignee} size={14} /> : null}
                  <Text style={styles.laneName} numberOfLines={1}>
                    {assignee === UNASSIGNED_LANE ? ru.unassigned : assignee}
                  </Text>
                  <Text style={styles.laneCount}>{group.length}</Text>
                </View>
                {group.map(card)}
              </View>
            ))
          : tasks.map(card)}
      </ScrollView>
    </View>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    column: { backgroundColor: colors.surfaceRaised, borderRadius: radii.md, overflow: 'hidden' },
    head: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      paddingHorizontal: spacing.sm,
      height: 36,
    },
    dot: { width: 6, height: 6, borderRadius: 3 },
    title: {
      flexShrink: 1,
      fontSize: 11,
      color: colors.muted,
      fontWeight: '600',
      letterSpacing: 0.6,
      textTransform: 'uppercase',
    },
    count: { fontSize: 10, color: colors.borderStrong, fontVariant: ['tabular-nums'] },
    fold: { marginLeft: 'auto', width: 24, height: 24, alignItems: 'center', justifyContent: 'center' },
    add: { marginLeft: 'auto', width: 24, height: 24, alignItems: 'center', justifyContent: 'center' },
    foldNext: { marginLeft: 0 },
    body: { padding: spacing.xs, gap: spacing.xs, paddingBottom: spacing.md, flexGrow: 1 },
    empty: { color: colors.borderStrong, fontSize: 11, textAlign: 'center', paddingVertical: spacing.md },
    lane: { gap: spacing.xs },
    laneHead: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 4, paddingTop: 4 },
    laneName: { flexShrink: 1, fontSize: 10, color: colors.muted },
    laneCount: { fontSize: 10, color: colors.borderStrong, fontVariant: ['tabular-nums'] },
    rail: {
      alignItems: 'center',
      gap: 6,
      paddingVertical: spacing.xs,
      backgroundColor: colors.surfaceRaised,
      borderRadius: radii.md,
    },
    railDotRow: { height: 20, alignItems: 'center', justifyContent: 'center' },
    railLabel: {
      position: 'absolute',
      fontSize: 11,
      color: colors.muted,
      fontWeight: '600',
      letterSpacing: 0.6,
      textTransform: 'uppercase',
      textAlign: 'center',
      transform: [{ rotate: '90deg' }],
    },
  });
