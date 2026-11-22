/**
 * One card from the PC's kanban board — read-only detail.
 *
 * What the workers left behind is what matters from a phone: the card's own description, the last
 * run's summary, and the comment timeline in order. No action buttons by design — starting,
 * moving, completing and commenting are the PC's (and the dispatcher's) job.
 */
import React, { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useBridge } from '../bridge/BridgeProvider';
import { describeError } from '../bridge/errors';
import type { KanbanTaskDetail } from '../bridge/types';
import { linksLabel, priorityLabel, priorityTone, statusLabel, statusTone, updatedLabel, type KanbanTone, type PriorityTone } from '../kanban/format';
import type { ScreenProps } from '../navigation/types';
import { radii, spacing, type, weight, usePalette, useThemedStyles, type Palette } from '../theme';

const toneMap = (colors: Palette): Record<KanbanTone, { bg: string; fg: string }> => ({
  running: { bg: colors.accentSoft, fg: colors.successText },
  blocked: { bg: colors.dangerSoft, fg: colors.dangerText },
  attention: { bg: colors.warnSoft, fg: colors.warnText },
  done: { bg: colors.successSoft, fg: colors.successText },
  neutral: { bg: colors.surfaceMuted, fg: colors.muted },
});

const priorityFg = (colors: Palette): Record<PriorityTone, string> => ({
  high: colors.dangerText,
  medium: colors.warnText,
  low: colors.muted,
});

export function TaskDetailScreen({ navigation, route }: ScreenProps<'TaskDetail'>) {
  const styles = useThemedStyles(makeStyles);
  const colors = usePalette();
  const bridge = useBridge();
  const { board, taskId } = route.params;
  const [detail, setDetail] = useState<KanbanTaskDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(
    async (quiet = false) => {
      if (!quiet) setLoading(true);
      try {
        const res = await bridge.client.kanbanTask(board, taskId);
        setDetail(res);
        setError(null);
      } catch (err) {
        setError(describeError(err, bridge.pairing.pcName));
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [board, bridge.client, bridge.pairing.pcName, taskId],
  );

  useEffect(() => {
    void load();
  }, [load]);

  const now = Date.now();
  const task = detail?.task;
  const tone = toneMap(colors)[statusTone(task?.status ?? '')];
  const priority = task ? priorityLabel(task.priority) : null;
  const priorityColor = priority ? priorityFg(colors)[priorityTone(task?.priority) ?? 'low'] : colors.muted;
  const links = task ? linksLabel(task) : null;

  const openTask = (id: string, title?: string) => {
    navigation.push('TaskDetail', { board, taskId: id, title });
  };

  return (
    <SafeAreaView style={styles.root} edges={['bottom']}>
      <ScrollView
        contentContainerStyle={styles.body}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => {
              setRefreshing(true);
              void load(true);
            }}
            tintColor={colors.accent}
          />
        }
      >
        {error ? (
          <View style={styles.banner} testID="kanban-task-error">
            <Text style={styles.bannerText}>{error}</Text>
            <Pressable onPress={() => void load()} hitSlop={8}>
              <Text style={styles.retry}>Try again</Text>
            </Pressable>
          </View>
        ) : null}

        {loading && !detail ? (
          <View style={styles.center}>
            <ActivityIndicator color={colors.accent} />
          </View>
        ) : null}

        {task ? (
          <>
            <View style={styles.card} testID="kanban-task-head">
              <View style={styles.headRow}>
                <View style={[styles.badge, { backgroundColor: tone.bg }]} testID="kanban-task-status">
                  <Text style={[styles.badgeText, { color: tone.fg }]}>{statusLabel(task.status)}</Text>
                </View>
                {priority ? <Text style={[styles.priority, { color: priorityColor }]}>{priority}</Text> : null}
              </View>
              <Text style={styles.title} testID="kanban-task-title">
                {task.title}
              </Text>
              <Text style={styles.meta}>
                {task.assignee ?? 'unassigned'} · {board} · {task.id}
              </Text>
              <Text style={styles.metaMuted}>
                {updatedLabel(task.updated_at, now) ? `updated ${updatedLabel(task.updated_at, now)}` : 'no update stamp'}
                {task.created_by ? ` · created by ${task.created_by}` : ''}
              </Text>
              {links ? <Text style={styles.metaMuted}>{links}</Text> : null}
              {task.block_kind ? (
                <Text style={[styles.metaMuted, { color: colors.warnText }]}>blocked ({task.block_kind})</Text>
              ) : null}
              {task.last_failure_error ? (
                <Text style={styles.failure} numberOfLines={4}>
                  last failure: {task.last_failure_error}
                </Text>
              ) : null}
            </View>

            {detail.parents.length || detail.children.length ? (
              <View style={styles.card}>
                <Text style={styles.section}>Links</Text>
                {detail.parents.map((p) => (
                  <Pressable key={p.id} onPress={() => openTask(p.id, p.title)} style={styles.linkRow}>
                    <Text style={styles.linkKind}>parent</Text>
                    <Text style={styles.linkTitle} numberOfLines={2}>
                      {p.title}
                    </Text>
                    <Text style={styles.linkStatus}>{statusLabel(p.status)}</Text>
                  </Pressable>
                ))}
                {detail.children.map((c) => (
                  <Pressable key={c.id} onPress={() => openTask(c.id, c.title)} style={styles.linkRow}>
                    <Text style={styles.linkKind}>subtask</Text>
                    <Text style={styles.linkTitle} numberOfLines={2}>
                      {c.title}
                    </Text>
                    <Text style={styles.linkStatus}>{statusLabel(c.status)}</Text>
                  </Pressable>
                ))}
              </View>
            ) : null}

            {task.body ? (
              <View style={styles.card} testID="kanban-task-body">
                <Text style={styles.section}>Description</Text>
                <Text style={styles.paragraph} selectable>
                  {task.body}
                </Text>
                {task.body_truncated ? <Text style={styles.metaMuted}>…truncated — full text on the PC.</Text> : null}
              </View>
            ) : null}

            {detail.last_run ? (
              <View style={styles.card} testID="kanban-task-last-run">
                <Text style={styles.section}>Last run’s summary</Text>
                <Text style={styles.metaMuted}>
                  {[detail.last_run.outcome ?? detail.last_run.status, updatedLabel(detail.last_run.ended_at, now)]
                    .filter(Boolean)
                    .join(' · ')}
                </Text>
                <Text style={styles.paragraph} selectable>
                  {detail.last_run.summary}
                </Text>
              </View>
            ) : null}

            <View style={styles.card} testID="kanban-task-timeline">
              <Text style={styles.section}>
                {task.comment_count ? `Comments (${task.comment_count})` : 'Comments'}
              </Text>
              {detail.comments.length === 0 ? (
                <Text style={styles.metaMuted}>No comments on this card.</Text>
              ) : (
                detail.comments.map((comment) => (
                  <View key={comment.id} style={styles.comment}>
                    <View style={styles.commentHead}>
                      <Text style={styles.commentAuthor}>{comment.author || 'unknown'}</Text>
                      <Text style={styles.metaMuted}>{updatedLabel(comment.created_at, now)}</Text>
                    </View>
                    <Text style={styles.paragraph} selectable>
                      {comment.body}
                    </Text>
                  </View>
                ))
              )}
            </View>

            <Text style={styles.footnote}>
              Read-only view. Cards are moved and completed on the PC — nothing on this screen changes them.
            </Text>
          </>
        ) : null}
      </ScrollView>
    </SafeAreaView>
  );
}

const makeStyles = (colors: Palette) => StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.bg },
  body: { padding: spacing.md, gap: spacing.sm, paddingBottom: spacing.xxl },
  banner: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
    backgroundColor: colors.warnSoft,
    borderRadius: radii.sm,
    padding: spacing.sm,
  },
  bannerText: { flex: 1, color: colors.warnText, fontSize: type.meta, lineHeight: 18 },
  retry: { color: colors.accent, fontSize: type.meta, fontWeight: weight.semibold },
  center: { paddingVertical: spacing.xl, alignItems: 'center' },
  card: { backgroundColor: colors.surface, borderRadius: radii.md, padding: spacing.md, gap: spacing.xs },
  headRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
  badge: { paddingHorizontal: 8, paddingVertical: 2, borderRadius: radii.pill },
  badgeText: { fontSize: 12, fontWeight: weight.semibold },
  priority: { fontSize: 12, color: colors.muted, fontWeight: weight.semibold },
  title: { fontSize: type.sub, color: colors.text, fontWeight: weight.semibold, lineHeight: 26 },
  meta: { fontSize: type.meta, color: colors.muted },
  metaMuted: { fontSize: 12, color: colors.muted },
  failure: { fontSize: 12, color: colors.dangerText, lineHeight: 18 },
  section: { fontSize: type.section, color: colors.muted, fontWeight: weight.semibold, textTransform: 'uppercase' },
  paragraph: { fontSize: type.body, color: colors.text, lineHeight: 22 },
  linkRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs, paddingVertical: 6 },
  linkKind: { width: 56, fontSize: 12, color: colors.muted },
  linkTitle: { flex: 1, fontSize: type.meta, color: colors.accent },
  linkStatus: { fontSize: 12, color: colors.muted },
  comment: { gap: 2, paddingTop: spacing.xs, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border },
  commentHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: spacing.xs },
  commentAuthor: { fontSize: type.meta, color: colors.text, fontWeight: weight.semibold },
  footnote: { fontSize: 12, color: colors.muted, lineHeight: 18, textAlign: 'center' },
});
