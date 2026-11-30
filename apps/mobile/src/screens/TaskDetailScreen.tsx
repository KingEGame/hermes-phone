/**
 * One card, drawn like the Hermes Desktop task drawer (`plugins/kanban/drawer.tsx`) in a single column:
 *
 *   status menu · short id · ⋯            ← the colour button moves the card (only legal moves)
 *   title, «работает · 34s» while an agent holds it
 *   callouts   — «ready but nobody will run it», then the PC's diagnostics with their recovery steps
 *   properties — assignee, priority, block kind, failures, workspace, model, who/when created
 *   links      — «Ждёт» / «Блокирует» chips that open the linked card
 *   description, result, latest summary (markdown), attachments (names only)
 *   feed       — Комментарии / Активность / Прогоны / Лог воркера, with the comment composer
 *
 * Reads come from `GET /v1/kanban/{board}/{id}` (+ `/log`); every write goes through the PC's own
 * `hermes kanban` (comment, status, requeue-with-note), and a refusal from the CLI is shown as it
 * came. What is decided where: `kanban/actions.ts` (moves, validation, answers) and
 * `kanban/detail.ts` (feed prose, tabs, diagnostics, property rows).
 *
 * Not on the phone (the bridge has no route yet): reassigning, editing the description, uploading
 * or downloading attachments, deleting, and the diagnostics' «reclaim».
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Keyboard,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { useFocusEffect } from '@react-navigation/native';
import * as Clipboard from 'expo-clipboard';
import { EllipsisVertical, FileText } from 'lucide-react-native';
import { useBridge } from '../bridge/BridgeProvider';
import { describeError } from '../bridge/errors';
import type { KanbanLog, KanbanTaskDetail } from '../bridge/types';
import { Avatar } from '../components/kanban/Avatar';
import { Callout } from '../components/kanban/Callout';
import { FeedTabs } from '../components/kanban/FeedTabs';
import { OptionSheet } from '../components/kanban/OptionSheet';
import { StatusMenu } from '../components/kanban/StatusMenu';
import { Markdown } from '../components/Markdown';
import { runClockLabel } from '../kanban/arc';
import { actionErrorText, needsConfirm, outcome, refusedTarget, statusTargets } from '../kanban/actions';
import { columnTone, shortId } from '../kanban/board';
import {
  diagnosticSteps,
  diagnosticTitle,
  linkChips,
  metaRows,
  readyUnassigned,
  severityTone,
  sizeLabel,
  summaryToShow,
  type DiagnosticStep,
  type FeedTab,
} from '../kanban/detail';
import { columnLabel, ru } from '../kanban/i18n';
import type { ScreenProps } from '../navigation/types';
import { radii, spacing, type, weight, usePalette, useThemedStyles, type Palette } from '../theme';

const POLL_MS = 15_000;
const POLL_LOG_MS = 5_000;
const AMBER = '#fbbf24';

type Notice = { kind: 'ok' | 'error'; text: string };

export function TaskDetailScreen({ navigation, route }: ScreenProps<'TaskDetail'>) {
  const styles = useThemedStyles(makeStyles);
  const colors = usePalette();
  const bridge = useBridge();
  const insets = useSafeAreaInsets();
  const { board, taskId } = route.params;
  const [detail, setDetail] = useState<KanbanTaskDetail | null>(null);
  const [log, setLog] = useState<KanbanLog | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [moving, setMoving] = useState(false);
  const [commenting, setCommenting] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [tab, setTab] = useState<FeedTab>('comments');
  /** Wall clock, bumped on every poll and every 5 s while an agent holds the card (run clock). */
  const [tick, setTick] = useState(() => Date.now());
  const scroller = useRef<ScrollView | null>(null);
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const alive = useRef(true);
  const hasDetail = useRef(false);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      if (noticeTimer.current) clearTimeout(noticeTimer.current);
    };
  }, []);

  const say = useCallback((kind: Notice['kind'], text: string) => {
    if (!alive.current) return;
    setNotice({ kind, text });
    if (noticeTimer.current) clearTimeout(noticeTimer.current);
    noticeTimer.current = setTimeout(() => setNotice(null), kind === 'error' ? 8000 : 3500);
  }, []);

  const load = useCallback(
    async (quiet = false) => {
      if (!quiet) setLoading(true);
      try {
        // The log is a bonus: a card that never ran, or a bridge that cannot read it, must not
        // hide the card itself.
        const [res, tail] = await Promise.all([
          bridge.client.kanbanTask(board, taskId),
          bridge.client.kanbanLog(board, taskId).catch(() => null),
        ]);
        if (!alive.current) return;
        hasDetail.current = true;
        setDetail(res);
        setLog(tail);
        setTick(Date.now());
        setError(null);
      } catch (err) {
        if (alive.current) setError(describeError(err, bridge.pairing.pcName));
      } finally {
        if (alive.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [board, bridge.client, bridge.pairing.pcName, taskId],
  );

  const task = detail?.task;
  const running = task?.status === 'running';

  // Fresh on every visit, then polled while the screen is in front (faster while the log of a running
  // card is open). Blur stops the timer; nothing is sent from a screen that is not shown.
  useFocusEffect(
    useCallback(() => {
      void load(hasDetail.current);
      const id = setInterval(() => void load(true), running && tab === 'log' ? POLL_LOG_MS : POLL_MS);
      return () => clearInterval(id);
    }, [load, running, tab]),
  );

  useEffect(() => {
    if (!running) return undefined;
    const id = setInterval(() => setTick(Date.now()), 5_000);
    return () => clearInterval(id);
  }, [running]);

  // Keyboard: edge-to-edge Android does not resize the window — pad by its height, as ChatScreen does,
  // and bring the composer (the end of the feed) into view.
  const [keyboard, setKeyboard] = useState(0);
  useEffect(() => {
    const showEvt = Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow';
    const hideEvt = Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide';
    const show = Keyboard.addListener(showEvt, (e) => {
      setKeyboard(e.endCoordinates.height);
      setTimeout(() => scroller.current?.scrollToEnd({ animated: true }), 50);
    });
    const hide = Keyboard.addListener(hideEvt, () => setKeyboard(0));
    return () => {
      show.remove();
      hide.remove();
    };
  }, []);
  const keyboardPad = keyboard === 0 ? 0 : Platform.OS === 'ios' ? Math.max(0, keyboard - insets.bottom) : keyboard;

  // ── actions ────────────────────────────────────────────────────────────────

  const describe = useCallback((err: unknown) => describeError(err, bridge.pairing.pcName), [bridge.pairing.pcName]);

  const doMove = useCallback(
    async (to: string, okText?: string) => {
      if (!detail || moving) return;
      const previous = detail;
      setMoving(true);
      // Optimistic: the button shows the new place at once and snaps back if the PC refuses.
      setDetail({ ...detail, task: { ...detail.task, status: to } });
      try {
        const res = await bridge.client.kanbanStatus(board, taskId, { to });
        const result = outcome(res, ru.statusRefused);
        if (!result.ok) {
          setDetail(previous);
          say('error', result.message);
          return;
        }
        say('ok', okText ?? ru.moved(columnLabel(to)));
        if (to === 'archived') {
          navigation.goBack();
          return;
        }
        await load(true);
      } catch (err) {
        setDetail(previous);
        say('error', actionErrorText(err, describe));
      } finally {
        if (alive.current) setMoving(false);
      }
    },
    [bridge.client, board, describe, detail, load, moving, navigation, say, taskId],
  );

  const move = useCallback(
    (to: string) => {
      if (!task || to === task.status) return;
      const refused = refusedTarget(to);
      if (refused) {
        say('error', refused);
        return;
      }
      const confirm = needsConfirm(to);
      if (!confirm) {
        void doMove(to);
        return;
      }
      Alert.alert(columnLabel(to), confirm === 'archived' ? ru.archiveConfirm : ru.doneConfirm, [
        { text: ru.cancel, style: 'cancel' },
        { text: columnLabel(to), style: confirm === 'archived' ? 'destructive' : 'default', onPress: () => void doMove(to) },
      ]);
    },
    [doMove, say, task],
  );

  const comment = useCallback(
    async (body: string, requeue: boolean): Promise<boolean> => {
      setCommenting(true);
      try {
        const res = await bridge.client.kanbanComment(board, taskId, body, requeue);
        const result = outcome(res, ru.commentFailed);
        if (!result.ok) {
          say('error', result.message);
          return false;
        }
        say('ok', requeue ? ru.notePosted : ru.commentPosted);
        await load(true);
        return true;
      } catch (err) {
        say('error', actionErrorText(err, describe));
        return false;
      } finally {
        if (alive.current) setCommenting(false);
      }
    },
    [bridge.client, board, describe, load, say, taskId],
  );

  const copy = useCallback(
    async (text: string, done: string) => {
      try {
        await Clipboard.setStringAsync(text);
        say('ok', done);
      } catch {
        say('error', text);
      }
    },
    [say],
  );

  const runStep = (step: DiagnosticStep) => {
    if (step.kind === 'unblock') void doMove('ready', ru.unblockedMessage(shortId(taskId)));
    else void copy(step.command, ru.commandCopied);
  };

  const openTask = (id: string, title?: string) => navigation.push('TaskDetail', { board, taskId: id, title });

  // ── view model ─────────────────────────────────────────────────────────────

  const nowSec = tick / 1000;
  const columns = detail?.columns ?? [];
  const tone = task ? columnTone(task.status, colors.muted) : colors.muted;
  const clock = task && running ? runClockLabel(task, nowSec, ru.working) : null;
  const rows = detail ? metaRows(detail, nowSec) : [];
  const chips = detail ? linkChips(detail, shortId) : { parents: [], children: [] };
  const summary = task ? summaryToShow(task) : null;
  const diagnostics = detail?.diagnostics ?? [];
  const canArchive = task ? statusTargets(task.status).includes('archived') : false;

  const menu = task
    ? [
        { key: 'copy-id', label: ru.copyTaskId },
        { key: 'copy-title', label: ru.copyTitle },
        ...(canArchive ? [{ key: 'archive', label: ru.archive, danger: true }] : []),
      ]
    : [];

  return (
    <SafeAreaView style={[styles.root, { paddingBottom: keyboardPad }]} edges={['bottom']}>
      {notice ? (
        <Pressable
          onPress={() => setNotice(null)}
          style={[styles.notice, notice.kind === 'error' ? styles.noticeError : styles.noticeOk]}
          testID="kanban-notice"
        >
          <Text style={[styles.noticeText, { color: notice.kind === 'error' ? colors.dangerText : colors.successText }]}>{notice.text}</Text>
        </Pressable>
      ) : null}

      <ScrollView
        ref={scroller}
        contentContainerStyle={styles.body}
        keyboardShouldPersistTaps="handled"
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
              <Text style={styles.retry}>{ru.retry}</Text>
            </Pressable>
          </View>
        ) : null}

        {loading && !detail ? (
          <View style={styles.center}>
            <ActivityIndicator color={colors.accent} />
          </View>
        ) : null}

        {task && detail ? (
          <>
            <View style={styles.head} testID="kanban-task-head">
              <View style={styles.headRow}>
                <StatusMenu status={task.status} columns={columns} busy={moving} onMove={move} />
                <Text style={styles.shortId} selectable>
                  {shortId(task.id)}
                </Text>
                <Pressable
                  onPress={() => setMenuOpen(true)}
                  hitSlop={10}
                  accessibilityRole="button"
                  accessibilityLabel={ru.taskActions}
                  style={styles.more}
                  testID="kanban-task-menu"
                >
                  <EllipsisVertical size={20} color={colors.muted} />
                </Pressable>
              </View>
              <Text style={styles.title} selectable testID="kanban-task-title">
                {task.title || task.id}
              </Text>
              {clock ? <Text style={[styles.clock, { color: tone }]}>{clock}</Text> : null}
            </View>

            {readyUnassigned(task) ? (
              <Callout tone={AMBER} title={ru.readyUnassignedTitle} testID="kanban-ready-unassigned">
                <Text style={styles.calloutText}>{ru.readyUnassignedBody}</Text>
              </Callout>
            ) : null}

            {diagnostics.length > 0 ? (
              <View style={styles.block} testID="kanban-diagnostics">
                <Text style={styles.section}>{ru.diagnosticsN(diagnostics.length)}</Text>
                {diagnostics.map((diag) => (
                  <Callout key={`${diag.kind}-${diag.last_seen_at ?? ''}`} tone={severityTone(diag.severity)} title={diagnosticTitle(diag)}>
                    <Text style={styles.calloutText}>{diag.detail}</Text>
                    <View style={styles.steps}>
                      {diagnosticSteps(diag).map((step) => (
                        <Pressable
                          key={`${step.kind}-${step.label}`}
                          onPress={() => runStep(step)}
                          disabled={moving}
                          style={[styles.step, step.suggested && styles.stepSuggested]}
                          accessibilityRole="button"
                        >
                          <Text style={styles.stepText}>{step.label}</Text>
                        </Pressable>
                      ))}
                    </View>
                  </Callout>
                ))}
              </View>
            ) : null}

            <View style={styles.card} testID="kanban-task-meta">
              {rows.map((row) => (
                <View key={row.key} style={styles.metaRow}>
                  <Text style={styles.metaLabel}>{row.label}</Text>
                  <Pressable
                    disabled={!row.copy}
                    onPress={() => void copy(row.value, ru.copied)}
                    style={styles.metaValueWrap}
                    accessibilityLabel={row.copy ? `${row.label}: ${row.value}` : undefined}
                  >
                    {row.key === 'assignee' && !row.muted ? <Avatar name={row.value} size={16} /> : null}
                    {row.badge ? (
                      <View style={styles.rowBadge}>
                        <Text style={styles.rowBadgeText}>{row.badge}</Text>
                      </View>
                    ) : null}
                    <Text
                      style={[
                        styles.metaValue,
                        row.muted && { color: colors.muted },
                        row.danger && { color: colors.dangerText },
                        row.mono && styles.mono,
                      ]}
                      selectable={!row.copy}
                    >
                      {row.value}
                    </Text>
                  </Pressable>
                </View>
              ))}
            </View>

            {chips.parents.length > 0 || chips.children.length > 0 ? (
              <View style={styles.block} testID="kanban-task-links">
                {([['parents', ru.blockedBy], ['children', ru.blocks]] as const).map(([side, label]) =>
                  chips[side].length > 0 ? (
                    <View key={side} style={styles.linkSide}>
                      <Text style={styles.section}>{label}</Text>
                      <View style={styles.chips}>
                        {chips[side].map((chip) => (
                          <Pressable
                            key={chip.id}
                            onPress={() => openTask(chip.id, chip.label)}
                            style={styles.chip}
                            accessibilityRole="button"
                            testID={`kanban-link-${chip.id}`}
                          >
                            <Text style={styles.chipText} numberOfLines={1}>
                              {chip.label}
                            </Text>
                          </Pressable>
                        ))}
                      </View>
                    </View>
                  ) : null,
                )}
              </View>
            ) : null}

            <View style={styles.block} testID="kanban-task-body">
              <Text style={styles.section}>{ru.description}</Text>
              {task.body ? <Markdown source={task.body} /> : <Text style={styles.muted}>{ru.noDescription}</Text>}
              {task.body_truncated ? <Text style={styles.muted}>…текст обрезан — полностью на ПК.</Text> : null}
            </View>

            {task.result ? (
              <View style={styles.block} testID="kanban-task-result">
                <Text style={styles.section}>{ru.result}</Text>
                <Markdown source={task.result} />
              </View>
            ) : null}

            {summary ? (
              <View style={styles.block} testID="kanban-task-summary">
                <Text style={styles.section}>{ru.latestSummary}</Text>
                <Markdown source={summary} />
              </View>
            ) : null}

            {Array.isArray(detail.attachments) && detail.attachments.length > 0 ? (
              <View style={styles.block} testID="kanban-task-attachments">
                <Text style={styles.section}>{ru.attachments(detail.attachments.length)}</Text>
                {detail.attachments.map((file) => (
                  <View key={file.id} style={styles.file}>
                    <FileText size={14} color={colors.muted} />
                    <Text style={styles.fileName} numberOfLines={1}>
                      {file.filename}
                    </Text>
                    <Text style={styles.fileSize}>{sizeLabel(file.size)}</Text>
                  </View>
                ))}
                <Text style={styles.muted}>{ru.attachmentsHint}</Text>
              </View>
            ) : null}

            <FeedTabs detail={detail} log={log} nowSec={nowSec} commentPending={commenting} onComment={comment} onTab={setTab} />
          </>
        ) : null}
      </ScrollView>

      <OptionSheet
        visible={menuOpen}
        title={ru.taskActions}
        options={menu}
        testID="kanban-task-menu-sheet"
        onClose={() => setMenuOpen(false)}
        onPick={(key) => {
          setMenuOpen(false);
          if (!task) return;
          if (key === 'copy-id') void copy(task.id, ru.copiedId(task.id));
          else if (key === 'copy-title') void copy(task.title || task.id, ru.copiedTitle);
          else if (key === 'archive') move('archived');
        }}
      />
    </SafeAreaView>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    root: { flex: 1, backgroundColor: colors.bg },
    body: { padding: spacing.md, gap: spacing.md, paddingBottom: spacing.xxl },
    notice: { marginHorizontal: spacing.md, marginTop: spacing.xs, padding: spacing.sm, borderRadius: radii.sm },
    noticeOk: { backgroundColor: colors.successSoft },
    noticeError: { backgroundColor: colors.dangerSoft },
    noticeText: { fontSize: type.meta, lineHeight: 18 },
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
    head: { gap: spacing.xs },
    headRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
    shortId: { fontSize: 11, color: colors.muted, fontFamily: 'monospace' },
    more: { marginLeft: 'auto', width: 32, height: 32, alignItems: 'center', justifyContent: 'center' },
    title: { fontSize: type.sub, color: colors.text, fontWeight: weight.semibold, lineHeight: 26 },
    clock: { fontSize: 12, fontWeight: weight.semibold },
    block: { gap: spacing.xs },
    section: { fontSize: type.section, color: colors.muted, fontWeight: weight.semibold, textTransform: 'uppercase', letterSpacing: 0.6 },
    muted: { fontSize: 12, color: colors.muted, lineHeight: 17 },
    calloutText: { fontSize: 12, color: colors.muted, lineHeight: 17 },
    steps: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.xs },
    step: { minHeight: 32, paddingHorizontal: 10, borderRadius: 6, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.borderStrong, justifyContent: 'center' },
    stepSuggested: { backgroundColor: colors.surfaceMuted },
    stepText: { fontSize: 12, color: colors.text },
    card: { backgroundColor: colors.surface, borderRadius: radii.md, paddingHorizontal: spacing.md, paddingVertical: spacing.xs },
    metaRow: { flexDirection: 'row', alignItems: 'flex-start', gap: spacing.sm, paddingVertical: 6 },
    metaLabel: { width: 112, fontSize: 12, color: colors.muted, paddingTop: 1 },
    metaValueWrap: { flex: 1, flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 6 },
    metaValue: { flexShrink: 1, fontSize: type.meta, color: colors.text, lineHeight: 18 },
    mono: { fontFamily: 'monospace', fontSize: 11 },
    rowBadge: { paddingHorizontal: 6, paddingVertical: 1, borderRadius: 4, backgroundColor: colors.surfaceMuted },
    rowBadgeText: { fontSize: 10, color: colors.muted },
    linkSide: { gap: 4 },
    chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
    chip: { maxWidth: '100%', paddingHorizontal: 10, paddingVertical: 6, borderRadius: 6, backgroundColor: colors.surfaceMuted },
    chipText: { fontSize: 12, color: colors.text },
    file: { flexDirection: 'row', alignItems: 'center', gap: 6 },
    fileName: { flex: 1, fontSize: type.meta, color: colors.text },
    fileSize: { fontSize: 11, color: colors.muted },
  });
