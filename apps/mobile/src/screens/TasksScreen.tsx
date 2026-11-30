/**
 * «Задачи» — the PC's kanban board (`GET /v1/kanban`), drawn like the Hermes Desktop board.
 *
 * One column per status, in the PC's own order, straight from the dispatcher's store: toned
 * columns about 85 % of the screen wide that snap as you swipe, empty ones folded into rails,
 * «В работе» split into lanes by profile, cards with the desktop's footer, and a travelling arc
 * around every card an agent is working on (its clock ticks against the PC's clock). Tapping a card
 * opens its detail; the only write on this screen is «new card» (the floating «+», or the «+» of the
 * Триаж / К запуску column), which goes through the PC's `hermes kanban create`. Boards are switched
 * with the chips on top; the
 * PC's active board is what opens first. What is decided where: `kanban/board.ts` (columns, rails,
 * lanes, footer), `kanban/arc.ts` (arc state, run clock, ring geometry).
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
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View, useWindowDimensions } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useFocusEffect } from '@react-navigation/native';
import { Plus } from 'lucide-react-native';
import { useBridge } from '../bridge/BridgeProvider';
import { describeError } from '../bridge/errors';
import { isBridgeError } from '../bridge/client';
import type { KanbanBoard, KanbanPage, KanbanTask } from '../bridge/types';
import { BoardHeader } from '../components/kanban/BoardHeader';
import { Column } from '../components/kanban/Column';
import { NewCardSheet } from '../components/kanban/NewCardSheet';
import { clockSkew, pcNowSeconds } from '../kanban/arc';
import {
  COLUMN_GAP,
  boardColumnNames,
  isCollapsed,
  lanePhase,
  reconcileOverrides,
  snapOffsets,
  toggleCollapse,
  columnWidth,
} from '../kanban/board';
import { STATUS_ORDER, groupByStatus, totalCards } from '../kanban/format';
import { ru } from '../kanban/i18n';
import { createRequestLane } from '../kanban/lane';
import { defaultBoardPrefs, type BoardPrefs } from '../kanban/prefs';
import { loadBoardPrefs, saveBoardPrefs } from '../kanban/prefsStore';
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
  const { width: screenWidth } = useWindowDimensions();
  /** «Lanes by profile» + the columns folded by hand — survive restarts. */
  const [prefs, setPrefs] = useState<BoardPrefs>(defaultBoardPrefs);
  /** PC clock minus the phone's, taken at the last answer: run clocks tick against the PC. */
  const skewRef = useRef(0);
  /** Wall clock, bumped every few seconds while a card is running so clocks and arcs stay true. */
  const [tick, setTick] = useState(() => Date.now());
  const phaseRef = useRef<string | null>(null);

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
        skewRef.current = clockSkew(res.now, Date.now());
        setTick(Date.now());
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

  /** The «new card» sheet: `column` = where the «+» was tapped (null = the floating «+»). */
  const [creating, setCreating] = useState<{ column: string | null } | null>(null);
  const createdOn = page?.board ?? picked ?? '';
  const onCreated = (taskId: string | null) => {
    setCreating(null);
    // The new card shows on the board at once, and opens when the PC said which one it made.
    void load(picked, true);
    if (taskId) navigation.navigate('TaskDetail', { board: createdOn, taskId, title: undefined });
  };

  const allBoards = page?.boards ?? [];
  const boards = useMemo<KanbanBoard[]>(() => allBoards.filter((b) => !b.archived), [allBoards]);
  const columns = useMemo(
    () =>
      groupByStatus(page?.items ?? [], boardColumnNames(page?.columns, STATUS_ORDER), page?.counts ?? {}).filter(
        (c) => c.status !== 'archived',
      ),
    [page?.items, page?.columns, page?.counts],
  );
  const nowSec = pcNowSeconds(tick, skewRef.current);
  const total = page ? totalCards(page.counts) : 0;
  const hasBoard = Boolean(page?.board) && boards.length > 0;
  const onlyArchived = !boards.length && allBoards.length > 0;
  const boardHasWork = columns.some((c) => c.total > 0);
  const hasRunning = columns.some((c) => c.status === 'running' && c.tasks.length > 0);

  const updatePrefs = useCallback((next: BoardPrefs) => {
    setPrefs(next);
    void saveBoardPrefs(next);
  }, []);

  // Saved view preferences, once.
  useEffect(() => {
    let alive = true;
    void loadBoardPrefs().then((saved) => {
      if (alive) setPrefs(saved);
    });
    return () => {
      alive = false;
    };
  }, []);

  // Run clocks and the heartbeat test only move when time does: tick every 5 s (the desktop's rate)
  // while this tab is in front and something is running; nothing ticks otherwise.
  useFocusEffect(
    useCallback(() => {
      if (!hasRunning) return undefined;
      setTick(Date.now());
      const id = setInterval(() => setTick(Date.now()), 5_000);
      return () => clearInterval(id);
    }, [hasRunning]),
  );

  // A hand-set fold lives only for the column's current empty/non-empty phase (desktop rule).
  const phase = lanePhase(columns.map((c) => ({ name: c.status, count: c.total })));
  const hasPage = page !== null;
  useEffect(() => {
    if (!hasPage) {
      phaseRef.current = null;
      return;
    }
    const next = reconcileOverrides(phaseRef.current, phase, prefs.collapsed);
    phaseRef.current = phase;
    if (next !== prefs.collapsed) updatePrefs({ ...prefs, collapsed: next });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reacts to the phase only
  }, [phase, hasPage]);

  const expandedWidth = columnWidth(screenWidth);
  const folded = columns.map((c) => isCollapsed(c.status, c.total, boardHasWork, prefs.collapsed));
  const offsets = useMemo(() => snapOffsets(folded, expandedWidth), [folded.join(','), expandedWidth]);

  return (
    <SafeAreaView style={styles.root} edges={['bottom']}>
      <BoardHeader
        boards={boards}
        active={page?.board ?? picked}
        total={total}
        refreshing={refreshing}
        lanesByProfile={prefs.lanesByProfile}
        onToggleLanes={() => updatePrefs({ ...prefs, lanesByProfile: !prefs.lanesByProfile })}
        onPick={pick}
        onRefresh={refresh}
      />

      {error ? (
        <View style={styles.banner} testID="kanban-error">
          <Text style={styles.bannerText}>{error}</Text>
          <Pressable onPress={retry} hitSlop={8}>
            <Text style={styles.retry}>{ru.retry}</Text>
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
          <Text style={styles.emptyTitle}>{onlyArchived ? ru.allArchived : ru.noBoards}</Text>
          <Text style={styles.emptyHint}>{onlyArchived ? ru.allArchivedHint : ru.noBoardsHint}</Text>
        </View>
      ) : null}

      {hasBoard ? (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.columns}
          snapToOffsets={offsets}
          snapToAlignment="start"
          decelerationRate="fast"
          testID="kanban-columns"
        >
          {columns.map((column, i) => (
            <Column
              key={column.status}
              name={column.status}
              tasks={column.tasks}
              total={column.total}
              collapsed={folded[i]}
              onToggle={() =>
                updatePrefs({
                  ...prefs,
                  collapsed: toggleCollapse(prefs.collapsed, column.status, column.total, boardHasWork),
                })
              }
              lanes={prefs.lanesByProfile}
              width={expandedWidth}
              nowSec={nowSec}
              refreshing={refreshing}
              onRefresh={refresh}
              onOpen={open}
              onCreate={(col) => setCreating({ column: col })}
            />
          ))}
        </ScrollView>
      ) : null}

      {hasBoard && createdOn ? (
        <>
          <Pressable
            onPress={() => setCreating({ column: null })}
            accessibilityRole="button"
            accessibilityLabel={ru.newTask}
            style={styles.fab}
            testID="kanban-fab"
          >
            <Plus size={24} color={colors.accentText} />
          </Pressable>
          <NewCardSheet
            visible={creating !== null}
            client={bridge.client}
            board={createdOn}
            column={creating?.column ?? null}
            tasks={page?.items ?? []}
            pcName={bridge.pairing.pcName}
            onClose={() => setCreating(null)}
            onCreated={onCreated}
          />
        </>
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
  columns: { padding: spacing.md, gap: COLUMN_GAP },
  fab: {
    position: 'absolute',
    right: spacing.md,
    bottom: spacing.lg,
    width: 56,
    height: 56,
    borderRadius: 28,
    backgroundColor: colors.accent,
    alignItems: 'center',
    justifyContent: 'center',
    elevation: 4,
    shadowColor: '#000',
    shadowOpacity: 0.25,
    shadowRadius: 4,
    shadowOffset: { width: 0, height: 2 },
  },
});
