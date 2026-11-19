/**
 * «Задачи» — the PC's kanban board (`GET /v1/kanban`), read-only.
 *
 * One column per status, in the PC's own `COLUMN_ORDER`, straight from the dispatcher's store. The
 * phone never creates, moves or completes a card: tapping one opens its detail (title, last
 * summary, comment timeline) and nothing on this screen writes. Boards are switched with the chips
 * on top; the PC's active board is what opens first.
 *
 * An empty board still renders every column (empty), so the shape of the workflow is visible and a
 * board that has not been filled yet does not look like an error.
 */
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useBridge } from '../bridge/BridgeProvider';
import { describeError } from '../bridge/errors';
import type { KanbanBoard, KanbanPage, KanbanTask } from '../bridge/types';
import { BoardHeader } from '../components/kanban/BoardHeader';
import { Column } from '../components/kanban/Column';
import { STATUS_ORDER, groupByStatus, totalCards } from '../kanban/format';
import type { ScreenProps } from '../navigation/types';
import { colors, radii, spacing, type, weight } from '../theme';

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

  const refresh = () => {
    setRefreshing(true);
    void load(true);
  };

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
  const hasBoard = Boolean(page?.board) && boards.length > 0;

  return (
    <SafeAreaView style={styles.root} edges={['bottom']}>
      <BoardHeader
        boards={boards}
        active={page?.board ?? board}
        total={total}
        refreshing={refreshing}
        onPick={pick}
        onRefresh={refresh}
      />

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

      {hasBoard ? (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.columns}
          testID="kanban-columns"
        >
          {columns.map((column) => (
            <Column
              key={column.status}
              column={column}
              now={now}
              refreshing={refreshing}
              onRefresh={refresh}
              onOpen={open}
            />
          ))}
        </ScrollView>
      ) : null}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.bg },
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
});
