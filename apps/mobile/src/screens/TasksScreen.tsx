/**
 * «Задачи» — the PC's kanban board (`GET /v1/kanban`), read-only.
 *
 * One column per status, in the PC's own `COLUMN_ORDER`, straight from the dispatcher's store. The
 * phone never creates, moves or completes a card: tapping one opens its detail (title, last
 * summary, comment timeline) and nothing on this screen writes. Boards are switched with the chips
 * on top; the PC's active board is what opens first.
 *
 * Refresh policy (see `kanban/lane.ts` for the request side):
 * - focus (first open, and every return from a card's detail) refetches — silently when columns are
 *   already on screen, with a spinner only on a cold start;
 * - picking another board clears the page first, so no card of the previous board survives the tap;
 * - blur cancels the in-flight request, unmount disposes the lane — nothing is sent after the
 *   screen is gone, and a late answer for a board we left is dropped.
 *
 * An empty board still renders every column (empty), so the shape of the workflow is visible and a
 * board that has not been filled yet does not look like an error.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useFocusEffect } from '@react-navigation/native';
import { useBridge } from '../bridge/BridgeProvider';
import { describeError } from '../bridge/errors';
import { isBridgeError } from '../bridge/client';
import type { KanbanBoard, KanbanPage, KanbanTask } from '../bridge/types';
import { BoardHeader } from '../components/kanban/BoardHeader';
import { Column } from '../components/kanban/Column';
import { STATUS_ORDER, groupByStatus, totalCards } from '../kanban/format';
import { createRequestLane } from '../kanban/lane';
import type { ScreenProps } from '../navigation/types';
import { radii, spacing, type, weight, usePalette, useThemedStyles, type Palette } from '../theme';

/** A cancelled request is not a failure: the screen asked for it to stop. */
const wasCancelled = (err: unknown) => isBridgeError(err) && err.code === 'ABORTED';

export function TasksScreen({ navigation }: ScreenProps<'Tasks'>) {
  const styles = useThemedStyles(makeStyles);
  const colors = usePalette();
  const bridge = useBridge();
  const [page, setPage] = useState<KanbanPage | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Board the user picked; null = whatever the PC says is active. */
  const [picked, setPicked] = useState<string | null>(null);
  /** What is actually on screen; kept beside state so effects can read it without re-subscribing. */
  const pageRef = useRef<KanbanPage | null>(null);

  // One lane per screen: newest request wins, and disposal is permanent.
  const laneRef = useRef<ReturnType<typeof createRequestLane> | null>(null);
  if (!laneRef.current) laneRef.current = createRequestLane();
  const lane = laneRef.current;

  const load = useCallback(
    async (wanted: string | null, quiet: boolean) => {
      const ticket = lane.begin();
      if (!ticket) return; // unmounted (or disposed) — send nothing
      if (!quiet) setLoading(true);
      try {
        const res = await bridge.client.kanban(wanted ? { board: wanted, signal: ticket.signal } : { signal: ticket.signal });
        if (!ticket.isCurrent()) return; // a newer board/focus already answered
        pageRef.current = res;
        setPage(res);
        setError(null);
      } catch (err) {
        if (!ticket.isCurrent() || wasCancelled(err)) return;
        // The board we picked is gone (removed or renamed on the PC): fall back to whatever board
        // the PC calls active instead of leaving the tab stuck on a slug that can never load.
        if (wanted && isBridgeError(err) && err.code === 'KANBAN_BOARD_NOT_FOUND') {
          setPicked(null);
          return;
        }
        setError(describeError(err, bridge.pairing.pcName));
      } finally {
        if (ticket.isCurrent()) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [bridge.client, bridge.pairing.pcName, lane],
  );

  // Load on open and on every return to the tab; silent once there is something to keep showing.
  useFocusEffect(
    useCallback(() => {
      void load(picked, pageRef.current !== null);
      return () => {
        // Blur: the answer is no longer wanted. A pull-to-refresh stopped this way must not leave
        // the header button disabled on the next visit.
        lane.cancel();
        setRefreshing(false);
      };
    }, [load, lane, picked]),
  );

  // Leaving the screen for good: abort and never send again.
  useEffect(() => () => lane.dispose(), [lane]);

  const refresh = () => {
    setRefreshing(true);
    void load(picked, pageRef.current !== null);
  };

  const pick = (slug: string) => {
    if (slug === (page?.board ?? picked)) return;
    // Drop the old board before the new request starts: its cards must never be visible under a
    // chip that already names another board. The focus effect reloads on `picked`.
    pageRef.current = null;
    setPage(null);
    setError(null);
    setRefreshing(false);
    setPicked(slug);
  };

  const retry = () => void load(picked, pageRef.current !== null);

  const open = (task: KanbanTask) => {
    navigation.navigate('TaskDetail', { board: page?.board ?? picked ?? '', taskId: task.id, title: task.title });
  };

  const allBoards = page?.boards ?? [];
  const boards = useMemo<KanbanBoard[]>(() => allBoards.filter((b) => !b.archived), [allBoards]);
  const columns = useMemo(
    () => groupByStatus(page?.items ?? [], page?.columns?.length ? page.columns : STATUS_ORDER, page?.counts ?? {}),
    [page?.items, page?.columns, page?.counts],
  );
  const now = Date.now();
  const total = page ? totalCards(page.counts) : 0;
  const hasBoard = Boolean(page?.board) && boards.length > 0;
  const onlyArchived = !boards.length && allBoards.length > 0;

  return (
    <SafeAreaView style={styles.root} edges={['bottom']}>
      <BoardHeader
        boards={boards}
        active={page?.board ?? picked}
        total={total}
        refreshing={refreshing}
        onPick={pick}
        onRefresh={refresh}
      />

      {error ? (
        <View style={styles.banner} testID="kanban-error">
          <Text style={styles.bannerText}>{error}</Text>
          <Pressable onPress={retry} hitSlop={8}>
            <Text style={styles.retry}>Try again</Text>
          </Pressable>
        </View>
      ) : null}

      {loading && !page ? (
        <View style={styles.center} testID="kanban-loading">
          <ActivityIndicator color={colors.accent} />
        </View>
      ) : null}

      {!loading && page && !boards.length && !error ? (
        <View style={styles.center} testID="kanban-empty">
          <Text style={styles.emptyTitle}>
            {onlyArchived ? 'Every board on the PC is archived.' : 'No task boards on the PC.'}
          </Text>
          <Text style={styles.emptyHint}>
            {onlyArchived
              ? 'Unarchive one on the PC and it shows up here.'
              : 'Boards are created on the PC (hermes kanban) and show up here.'}
          </Text>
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

const makeStyles = (colors: Palette) => StyleSheet.create({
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
