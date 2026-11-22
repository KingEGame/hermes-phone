/**
 * One card in a column: title, who has it, priority, link/comment counters.
 *
 * Read-only by design — it is a Pressable only so it can open the card's detail; there is no
 * long-press, drag or action sheet, because moving a card is the dispatcher's job on the PC.
 */
import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { GitBranch, MessageSquare } from 'lucide-react-native';
import type { KanbanTask } from '../../bridge/types';
import {
  commentsLabel,
  linksLabel,
  priorityLabel,
  priorityTone,
  updatedLabel,
  type PriorityTone,
} from '../../kanban/format';
import { radii, spacing, type, weight, usePalette, useThemedStyles, type Palette } from '../../theme';

const priorityFg = (colors: Palette): Record<PriorityTone, string> => ({
  high: colors.dangerText,
  medium: colors.warnText,
  low: colors.muted,
});

const priorityBg = (colors: Palette): Record<PriorityTone, string> => ({
  high: colors.dangerSoft,
  medium: colors.warnSoft,
  low: colors.surfaceMuted,
});

interface Props {
  task: KanbanTask;
  /** Clock for the relative stamp — passed in so every card on screen agrees. */
  now: number;
  onOpen: (task: KanbanTask) => void;
}

export function TaskCard({ task, now, onOpen }: Props) {
  const styles = useThemedStyles(makeStyles);
  const colors = usePalette();
  const priority = priorityLabel(task.priority);
  const tone = priorityTone(task.priority);
  const links = linksLabel(task);
  const comments = commentsLabel(task.comment_count);
  const updated = updatedLabel(task.updated_at, now);

  return (
    <Pressable
      onPress={() => onOpen(task)}
      style={({ pressed }) => [styles.card, pressed && styles.cardPressed]}
      testID={`kanban-task-${task.id}`}
    >
      <Text style={styles.title} numberOfLines={3}>
        {task.title}
      </Text>

      <View style={styles.metaRow}>
        <Text style={styles.meta} numberOfLines={1}>
          {task.assignee ?? 'unassigned'}
        </Text>
        {updated ? <Text style={styles.metaMuted}>{updated}</Text> : null}
      </View>

      {priority || links || comments ? (
        <View style={styles.badges}>
          {priority && tone ? (
            <View style={[styles.badge, { backgroundColor: priorityBg(colors)[tone] }]} testID={`kanban-priority-${task.id}`}>
              <Text style={[styles.badgeText, { color: priorityFg(colors)[tone] }]}>{priority}</Text>
            </View>
          ) : null}
          {links ? (
            <View style={styles.counter}>
              <GitBranch size={12} color={colors.muted} />
              <Text style={styles.counterText} numberOfLines={1}>
                {links}
              </Text>
            </View>
          ) : null}
          {comments ? (
            <View style={styles.counter}>
              <MessageSquare size={12} color={colors.muted} />
              <Text style={styles.counterText} numberOfLines={1}>
                {comments}
              </Text>
            </View>
          ) : null}
        </View>
      ) : null}
    </Pressable>
  );
}

const makeStyles = (colors: Palette) => StyleSheet.create({
  card: { backgroundColor: colors.surface, borderRadius: radii.sm, padding: spacing.sm, gap: 4 },
  cardPressed: { backgroundColor: colors.surfaceMuted },
  title: { fontSize: type.body, color: colors.text, fontWeight: weight.semibold, lineHeight: 22 },
  metaRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: spacing.xs },
  meta: { flexShrink: 1, fontSize: type.meta, color: colors.muted },
  metaMuted: { fontSize: 12, color: colors.muted },
  badges: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 6, paddingTop: 2 },
  badge: { paddingHorizontal: 6, paddingVertical: 1, borderRadius: radii.pill },
  badgeText: { fontSize: 11, fontWeight: weight.semibold },
  counter: { flexDirection: 'row', alignItems: 'center', gap: 3 },
  counterText: { fontSize: 11, color: colors.muted },
});
