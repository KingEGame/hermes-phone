/**
 * «Задачи» — the PC's kanban board (`GET /v1/kanban`), read-only.
 *
 * One column per status, straight from the dispatcher's own store. The phone never creates, moves
 * or completes a card: tapping one opens its detail (title, last summary, comment timeline) and
 * nothing on this screen writes. Boards are switched with the chips on top; the PC's active board
 * is what opens first.
 */
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { RefreshCw } from 'lucide-react-native';
import { useBridge } from '../bridge/BridgeProvider';
import { describeError } from '../bridge/errors';
import type { KanbanBoard, KanbanPage, KanbanTask } from '../bridge/types';
import {
  STATUS_ORDER,
  groupByStatus,
  linksLabel,
  priorityLabel,
  statusLabel,
  statusTone,
  totalCards,
  updatedLabel,
  type KanbanTone,
} from '../kanban/format';
import type { ScreenProps } from '../navigation/types';
import { colors, radii, spacing, type, weight } from '../theme';

const TONE: Record<KanbanTone, { bg: string; fg: string }> = {
  running: { bg: colors.accentSoft, fg: colors.successText },
  blocked: { bg: colors.dangerSoft, fg: colors.dangerText },
  attention: { bg: colors.warnSoft, fg: colors.warnText },
  done: { bg: colors.successSoft, fg: colors.successText },
  neutral: { bg: colors.surfaceMuted, fg: colors.muted },
};

const COLUMN_WIDTH = 264;

export function TasksScreen({ navigation }: ScreenProps<'Tasks'>) {
  const bridge = useBridge();
  const [page, setPage] = useState<KanbanPage | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Board the user picked; null = whatever the PC says is active. */
  const [board, setBoard] = useState<string | null>(null);

  const load = useCallback(
    async (quiet = false, wanted: string | null = board) => {
      if (!quiet) setLoading(true);
      try {
        const res = await bridge.client.kanban(wanted ? { board: wanted } : {});
        setPage(res);
        setError(null);
        // The PC resolved a default board — remember it so the chip row highlights the right one.
        if (!wanted && res.board) setBoard(res.board);
      } catch (err) {
        setError(describeError(err, bridge.pairing.pcName));
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [board, bridge.client, bridge.pairing.pcName],
  );

  useEffect(() => {
    void load();
    // Only on mount: afterwards board switches and pull-to-refresh drive reloads.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const pick = (slug: string) => {
    if (slug === board) return;
    setBoard(slug);
    void load(false, slug);
  };

  const open = (task: KanbanTask) => {
    navigation.navigate('TaskDetail', { board: page?.board ?? board ?? '', taskId: task.id, title: task.title });
  };

  const boards = useMemo<KanbanBoard[]>(() => (page?.boards ?? []).filter((b) => !b.archived), [page?.boards]);
  const columns = useMemo(
    () => groupByStatus(page?.items ?? [], page?.columns?.length ? page.columns : STATUS_ORDER, page?.counts ?? {}),
    [page?.items, page?.columns, page?.counts],
  );
  const now = Date.now();
  const total = page ? totalCards(page.counts) : 0;

  return (
    <SafeAreaView style={styles.root} edges={['bottom']}>
      <View style={styles.top}>
        <View style={styles.topRow}>
          <Text style={styles.lead}>
            {page?.board
              ? `${total} ${total === 1 ? 'card' : 'cards'} on “${boards.find((b) => b.slug === page.board)?.name ?? page.board}”. `
                + 'Read-only: work is started and finished on the PC.'
              : 'Task boards live on the PC. Nothing here can change them.'}
          </Text>
          <Pressable
            onPress={() => {
              setRefreshing(true);
              void load(true);
            }}
            hitSlop={8}
            style={styles.refreshButton}
            testID="kanban-refresh"
          >
            <RefreshCw size={18} color={colors.accent} />
          </Pressable>
        </View>

        {boards.length > 1 ? (
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.chips}>
            {boards.map((b) => {
              const active = b.slug === page?.board;
              return (
                <Pressable
                  key={b.slug}
                  onPress={() => pick(b.slug)}
                  style={[styles.chip, active && styles.chipActive]}
                  testID={`kanban-board-${b.slug}`}
                >
                  <Text style={[styles.chipText, active && styles.chipTextActive]} numberOfLines={1}>
                    {b.name}
                  </Text>
                  <Text style={[styles.chipCount, active && styles.chipTextActive]}>{b.task_count}</Text>
                </Pressable>
              );
            })}
          </ScrollView>
        ) : null}
      </View>

      {error ? (
        <View style={styles.banner} testID="kanban-error">
          <Text style={styles.bannerText}>{error}</Text>
          <Pressable onPress={() => void load()} hitSlop={8}>
            <Text style={styles.retry}>Try again</Text>
          </Pressable>
        </View>
      ) : null}

      {loading && !page ? (
        <View style={styles.center}>
          <ActivityIndicator color={colors.accent} />
        </View>
      ) : null}

      {!loading && page && !boards.length && !error ? (
        <View style={styles.center} testID="kanban-empty">
          <Text style={styles.emptyTitle}>No task boards on the PC.</Text>
          <Text style={styles.emptyHint}>Boards are created on the PC (hermes kanban) and show up here.</Text>
        </View>
      ) : null}

      {!loading && page && boards.length > 0 && !page.items.length && !error ? (
        <View style={styles.center} testID="kanban-board-empty">
          <Text style={styles.emptyTitle}>No cards on this board.</Text>
        </View>
      ) : null}

      {page && boards.length > 0 ? (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.columns}
          testID="kanban-columns"
        >
          {columns.map((column) => {
            const tone = TONE[statusTone(column.status)];
            return (
              <View key={column.status} style={styles.column} testID={`kanban-column-${column.status}`}>
                <View style={styles.columnHead}>
                  <View style={[styles.dot, { backgroundColor: tone.fg }]} />
                  <Text style={styles.columnTitle}>{column.label}</Text>
                  <Text style={styles.columnCount}>{column.total}</Text>
                </View>
                <ScrollView
                  contentContainerStyle={styles.columnBody}
                  showsVerticalScrollIndicator={false}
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
                  {column.tasks.length === 0 ? <Text style={styles.columnEmpty}>—</Text> : null}
                  {column.tasks.map((task) => {
                    const priority = priorityLabel(task.priority);
                    const links = linksLabel(task);
                    const updated = updatedLabel(task.updated_at, now);
                    return (
                      <Pressable
                        key={task.id}
                        onPress={() => open(task)}
                        style={({ pressed }) => [styles.card, pressed && styles.cardPressed]}
                        testID={`kanban-task-${task.id}`}
                      >
                        <Text style={styles.title} numberOfLines={3}>
                          {task.title}
                        </Text>
                        <View style={styles.metaRow}>
                          <Text style={styles.meta} numberOfLines={1}>
                            {task.assignee ?? 'unassigned'}
                            {priority ? ` · ${priority}` : ''}
                          </Text>
                          {updated ? <Text style={styles.metaMuted}>{updated}</Text> : null}
                        </View>
                        {links ? <Text style={styles.links}>{links}</Text> : null}
                      </Pressable>
                    );
                  })}
                </ScrollView>
              </View>
            );
          })}
        </ScrollView>
      ) : null}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.bg },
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
  banner: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
    backgroundColor: colors.warnSoft,
    borderRadius: radii.sm,
    padding: spacing.sm,
    marginHorizontal: spacing.md,
    marginTop: spacing.sm,
  },
  bannerText: { flex: 1, color: colors.warnText, fontSize: type.meta, lineHeight: 18 },
  retry: { color: colors.accent, fontSize: type.meta, fontWeight: weight.semibold },
  center: { flex: 1, padding: spacing.xl, alignItems: 'center', justifyContent: 'center', gap: spacing.xs },
  emptyTitle: { fontSize: type.body, color: colors.text, fontWeight: weight.semibold, textAlign: 'center' },
  emptyHint: { fontSize: type.meta, color: colors.muted, textAlign: 'center', lineHeight: 18 },
  columns: { padding: spacing.md, gap: spacing.sm },
  column: { width: COLUMN_WIDTH, backgroundColor: colors.surfaceRaised, borderRadius: radii.md, overflow: 'hidden' },
  columnHead: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs,
  },
  dot: { width: 8, height: 8, borderRadius: 4 },
  columnTitle: { flex: 1, fontSize: type.meta, color: colors.text, fontWeight: weight.semibold },
  columnCount: { fontSize: 12, color: colors.muted },
  columnBody: { padding: spacing.xs, gap: spacing.xs, paddingBottom: spacing.md, flexGrow: 1 },
  columnEmpty: { color: colors.muted, fontSize: type.meta, padding: spacing.xs },
  card: { backgroundColor: colors.surface, borderRadius: radii.sm, padding: spacing.sm, gap: 4 },
  cardPressed: { backgroundColor: colors.surfaceMuted },
  title: { fontSize: type.body, color: colors.text, fontWeight: weight.semibold, lineHeight: 22 },
  metaRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: spacing.xs },
  meta: { flexShrink: 1, fontSize: type.meta, color: colors.muted },
  metaMuted: { fontSize: 12, color: colors.muted },
  links: { fontSize: 12, color: colors.muted },
});
