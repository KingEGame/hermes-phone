/**
 * Home — the app's start screen. One screen, top to bottom, answers three questions:
 * is the PC reachable, is it waiting for me, and where do I continue?
 *
 * Everything here is derived from what the socket already mirrors (`sessions`, `approvals`,
 * `outbox`) plus `bridge.health` — see `../chat/home.ts` for the pure selectors, so the dashboard
 * costs no extra round-trips and the counters can be unit-tested without React.
 *
 * Offline is a first-class state: instead of stale zeros the connection card explains what Tailscale
 * is for and offers the two things that actually help (retry, another PC). Nothing renders as an
 * empty placeholder.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import {
  ChevronDown,
  ChevronRight,
  Clock,
  FolderOpen,
  HelpCircle,
  Kanban,
  List,
  Mic,
  Plus,
  Search as SearchIcon,
  Settings,
  WifiOff,
} from 'lucide-react-native';
import { useBridge, type Connection } from '../bridge/BridgeProvider';
import { tabBarOf } from '../navigation/crossTab';
import { describeError } from '../bridge/errors';
import { contextLabel } from '../bridge/projectContext';
import { sessionTitle } from '../bridge/format';
import type { AddressKind } from '../bridge/network';
import type { ApprovalRequest, KanbanTask } from '../bridge/types';
import type { RootStackParamList, ScreenProps } from '../navigation/types';
import { HubSwitcher } from '../components/HubSwitcher';
import { MateTile } from '../components/MateTile';
import { timeLeft } from '../chat/actions';
import {
  activeCards,
  cardTarget,
  countsLine,
  homeCounts,
  projectLine,
  projectRibbon,
  recentChats,
  upcomingJobs,
  waitingCards,
  whenLabel,
} from '../chat/home';
import { useHomeWidgets } from '../chat/homeWidgets';
import { statusLabel } from '../kanban/format';
import { SessionRow } from './SessionsScreen';
import { radii, spacing, type, weight, usePalette, useThemedStyles, type Palette } from '../theme';

const connMap = (colors: Palette): Record<Connection, { label: string; color: string }> => ({
  online: { label: 'Live', color: colors.healthy },
  connecting: { label: 'Подключение…', color: colors.degraded },
  offline: { label: 'Нет связи', color: colors.down },
  revoked: { label: 'Привязка отозвана', color: colors.down },
  unpaired: { label: 'Не привязан', color: colors.muted },
});

const CARD_KIND: Record<ApprovalRequest['kind'], string> = {
  exec: 'Подтверждение команды',
  slash: 'Слэш-команда',
  clarify: 'Вопрос от агента',
};

/**
 * Opens a chat from Home. Chat lives in the Чаты tab's stack, so the tap has to name that tab and
 * the screen inside it — a bare `navigate('Chat')` from Home's own stack stops at the tab bar, which
 * has no `Chat` route. Same for a launcher shortcut (`quick/last-chat`) fired from any tab.
 */
function openChat(
  navigation: ScreenProps<'Home'>['navigation'],
  params: RootStackParamList['Chat'],
): void {
  tabBarOf(navigation)?.navigate('Sessions', { screen: 'Chat', params });
}

export function HomeScreen({ navigation, route }: ScreenProps<'Home'>) {
  const styles = useThemedStyles(makeStyles);
  const colors = usePalette();
  const bridge = useBridge();
  const { mirror } = bridge;
  const conn = connMap(colors)[bridge.connection];
  const live = bridge.connection === 'online';
  const [hubsOpen, setHubsOpen] = useState(false);
  const [creating, setCreating] = useState<'chat' | 'dictate' | null>(null);
  const [chatError, setChatError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  // The dashboard ages on its own: when the soonest card dies the counters and «Вас ждут» must drop
  // it without waiting for the next socket frame (the PC sweeps expired cards silently).
  const [now, setNow] = useState(() => Date.now());
  const nextDeadline = useMemo(() => {
    const at = mirror.approvals
      .map((c) => c.expiresAt)
      .filter((x): x is number => x != null && x * 1000 > now);
    return at.length ? Math.min(...at) : null;
  }, [mirror.approvals, now]);
  useEffect(() => {
    if (!nextDeadline) return;
    const ms = Math.min(Math.max(0, nextDeadline * 1000 - Date.now()) + 250, 60_000);
    const t = setTimeout(() => setNow(Date.now()), ms);
    return () => clearTimeout(t);
  }, [nextDeadline, now]);

  const counts = useMemo(() => homeCounts(mirror, now), [mirror, now]);
  const cards = useMemo(() => waitingCards(mirror, now), [mirror, now]);
  const chats = useMemo(() => recentChats(mirror, 3, now), [mirror, now]);
  const projects = useMemo(() => projectRibbon(mirror, now), [mirror, now]);

  // The PC's own scheduler and dispatcher. The hook owns the request budget (one read per section
  // per 30 s, cancelled on blur) — Home only trims the answer to three rows and renders it.
  const widgets = useHomeWidgets(bridge.client, { enabled: live, pcName: bridge.pairing.pcName });
  const jobs = useMemo(() => upcomingJobs(widgets.jobs, now, 3), [widgets.jobs, now]);
  const tasks = useMemo(() => activeCards(widgets.cards, 3), [widgets.cards]);

  const onRefresh = async () => {
    setRefreshing(true);
    await Promise.all([
      bridge.refreshSessions(),
      bridge.refreshApprovals(),
      bridge.refreshHealth(),
      widgets.refresh(),
    ]);
    setRefreshing(false);
  };

  /** «Новый чат» and «Диктовка» both create a chat; only the second one asks ChatScreen for the mic. */
  const startChat = useCallback(
    async (dictate: boolean) => {
      setCreating(dictate ? 'dictate' : 'chat');
      setChatError(null);
      try {
        // The chat inherits the project the user last opened (ProjectScreen publishes it);
        // `newChat()` picks it up on the PC and puts the folder into the session's cwd.
        const project = contextLabel(bridge.currentProject);
        const chatId = await bridge.newChat();
        openChat(navigation, {
          chatId,
          title: project ? `Новый чат · ${project}` : 'Новый чат',
          project,
          dictate,
        });
      } catch (err) {
        // The PC answered nothing (or refused): say why here, the screen has no other place for it.
        setChatError(describeError(err, bridge.pairing.pcName));
      } finally {
        setCreating(null);
      }
    },
    [bridge, navigation],
  );

  const openCard = (card: ApprovalRequest) =>
    openChat(navigation, { ...cardTarget(mirror, card), title: card.title });

  /**
   * Widget taps: the dashboard never becomes a second board or a second scheduler — the section
   * header opens the tab, a row opens that screen's subject. Both live in other stacks, so the tap
   * names the tab first (`tabBarOf`), exactly like `openChat` does for the Чаты tab.
   */
  const openCron = () => tabBarOf(navigation)?.navigate('Cron', { screen: 'Cron' });
  const openTasks = () => tabBarOf(navigation)?.navigate('Tasks', { screen: 'Tasks' });
  const openTask = (task: KanbanTask) => {
    const tabs = tabBarOf(navigation);
    if (!tabs) return;
    // The detail screen is addressed by board slug; without one (a cold board read) the list is
    // still the honest destination.
    if (widgets.board) {
      tabs.navigate('Tasks', {
        screen: 'TaskDetail',
        params: { board: widgets.board, taskId: task.id, title: task.title },
      });
    } else {
      tabs.navigate('Tasks', { screen: 'Tasks' });
    }
  };

  /**
   * Launcher shortcuts (`hermes-phone://quick/…`, see `../navigation/quick.ts`): Home is where a
   * shortcut becomes something — a chat is created on the PC, the newest chat is opened, or the
   * offline card below explains why neither can happen. `quickAt` makes a second press of the same
   * shortcut a fresh action rather than "params did not change".
   */
  const handledQuickAt = useRef(0);
  useEffect(() => {
    const quick = route.params?.quick;
    const at = route.params?.quickAt ?? 0;
    if (!quick || at <= handledQuickAt.current) return;
    handledQuickAt.current = at;
    if (quick === 'last-chat') {
      const last = recentChats(mirror, 1, Date.now())[0];
      if (last) openChat(navigation, { sessionId: last.id, title: sessionTitle(last) });
      else navigation.navigate('Sessions');
      return;
    }
    void startChat(quick === 'dictate');
  }, [route.params?.quick, route.params?.quickAt, mirror, navigation, startChat]);

  return (
    <SafeAreaView style={styles.root} edges={['top', 'bottom']}>
      <ScrollView
        contentContainerStyle={styles.content}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} />}
      >
        {/* ── status: who we are talking to and how it is going ── */}
        <View style={styles.topBar}>
          <Pressable
            onPress={() => setHubsOpen(true)}
            style={styles.hubBtn}
            hitSlop={8}
            accessibilityLabel="Сменить компьютер"
            testID="home-hub-switcher"
          >
            <View style={styles.hubText}>
              <Text style={styles.hubName} numberOfLines={1}>
                {bridge.pairing.pcName ?? 'Hermes'}
              </Text>
              <View style={styles.hubSub}>
                <View style={[styles.dot, { backgroundColor: conn.color }]} />
                <Text style={styles.hubSubText}>
                  {conn.label}
                  {bridge.hubs.length > 1 ? ` · ${bridge.hubs.length} ПК` : ''}
                </Text>
              </View>
            </View>
            <ChevronDown size={16} color={colors.muted} />
          </Pressable>
          <View style={styles.icons}>
            <Pressable onPress={() => navigation.navigate('Search')} hitSlop={10} testID="home-search">
              <SearchIcon size={20} color={colors.text} />
            </Pressable>
            <Pressable onPress={() => navigation.navigate('Settings')} hitSlop={10} testID="home-settings">
              <Settings size={21} color={colors.text} />
            </Pressable>
          </View>
        </View>

        {live ? (
          <Pressable style={styles.statusCard} onPress={() => navigation.navigate('Sessions')} testID="home-all-chats">
            <View style={styles.statusRow}>
              <Text style={styles.counts}>{countsLine(counts)}</Text>
              <ChevronRight size={18} color={colors.muted} />
            </View>
            <Text style={styles.statusHint}>
              Все чаты
              {bridge.activeKind === 'lan'
                ? ' · напрямую по домашнему Wi-Fi'
                : bridge.activeKind === 'tailscale'
                  ? ' · через Tailscale'
                  : bridge.activeKind
                    ? ' · по имени хоста'
                    : ''}
            </Text>
          </Pressable>
        ) : (
          <ConnectionCard
            connection={bridge.connection}
            pcName={bridge.pairing.pcName}
            activeUrl={bridge.activeUrl}
            kind={bridge.activeKind}
            lastError={bridge.lastError}
            hubCount={bridge.hubs.length}
            busy={refreshing}
            onRetry={() => void onRefresh()}
            onPair={() => tabBarOf(navigation)?.navigate('Settings', { screen: 'Pair' })}
            onHubs={() => setHubsOpen(true)}
            onCachedChats={() => navigation.navigate('Sessions')}
          />
        )}

        {/* ── «Mate»: the face and what it is doing; tap → the control panel ── */}
        <MateTile onPress={() => navigation.navigate('Mate')} />

        {/* ── «Вас ждут»: the only block the PC is actually blocked on ── */}
        {live && cards.length ? (
          <View style={styles.section}>
            <Text style={styles.sectionTitle}>Вас ждут</Text>
            {cards.slice(0, 3).map((c) => (
              <Pressable
                key={c.id}
                onPress={() => openCard(c)}
                style={({ pressed }) => [styles.waitCard, pressed && { opacity: 0.85 }]}
                testID={`home-wait-${c.id}`}
              >
                <View style={styles.waitHead}>
                  {c.kind === 'clarify' ? (
                    <HelpCircle size={14} color={colors.warnText} />
                  ) : (
                    <Clock size={14} color={colors.warnText} />
                  )}
                  <Text style={styles.waitKind}>{CARD_KIND[c.kind]}</Text>
                  {c.expiresAt ? <Text style={styles.waitTimer}>{timeLeft(c.expiresAt)}</Text> : null}
                </View>
                <Text style={styles.waitTitle} numberOfLines={1}>
                  {c.title}
                </Text>
                {c.command || c.text ? (
                  <Text style={styles.waitBody} numberOfLines={2}>
                    {c.command ?? c.text}
                  </Text>
                ) : null}
              </Pressable>
            ))}
            {cards.length > 3 ? (
              <Pressable onPress={() => navigation.navigate('Sessions')}>
                <Text style={styles.more}>ещё {cards.length - 3} — в списке чатов</Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}

        {/* ── «Ближайшие задания»: what the PC's scheduler will do next (≤3, tap → Авто) ── */}
        {live && jobs.length ? (
          <View style={styles.section}>
            <View style={styles.sectionHead}>
              <Pressable onPress={openCron} hitSlop={8} testID="home-jobs-title">
                <Text style={styles.sectionTitle}>Ближайшие задания</Text>
              </Pressable>
              <Pressable onPress={openCron} hitSlop={8} testID="home-jobs-all">
                <Text style={styles.link}>все</Text>
              </Pressable>
            </View>
            <View style={styles.list}>
              {jobs.map((job, i) => {
                const when = whenLabel(job.next_run_at, now);
                const schedule = job.schedule_display || job.schedule?.expr || 'расписание не задано';
                return (
                  <Pressable
                    key={job.id}
                    onPress={openCron}
                    style={({ pressed }) => [styles.widgetRow, i ? styles.sep : null, pressed && { opacity: 0.85 }]}
                    testID={`home-job-${job.id}`}
                  >
                    <Clock size={15} color={colors.muted} />
                    <View style={styles.widgetBody}>
                      <Text style={styles.widgetTitle} numberOfLines={1}>
                        {job.name}
                      </Text>
                      <Text style={styles.widgetMeta} numberOfLines={1}>
                        {schedule}
                        {when ? ` · ${when}` : ''}
                      </Text>
                    </View>
                    <ChevronRight size={16} color={colors.muted} />
                  </Pressable>
                );
              })}
            </View>
          </View>
        ) : null}

        {/* ── «Активные задачи»: running/review cards (≤3, tap → Задачи → карточка) ── */}
        {live && tasks.length ? (
          <View style={styles.section}>
            <View style={styles.sectionHead}>
              <Pressable onPress={openTasks} hitSlop={8} testID="home-tasks-title">
                <Text style={styles.sectionTitle}>Активные задачи</Text>
              </Pressable>
              <Pressable onPress={openTasks} hitSlop={8} testID="home-tasks-all">
                <Text style={styles.link}>все</Text>
              </Pressable>
            </View>
            {tasks.map((task) => {
              // The same two statuses the board colours: running = work, review = a decision waits.
              const tone =
                task.status === 'running'
                  ? { bg: colors.successSoft, fg: colors.successText }
                  : { bg: colors.warnSoft, fg: colors.warnText };
              return (
                <Pressable
                  key={task.id}
                  onPress={() => openTask(task)}
                  style={({ pressed }) => [styles.taskCard, pressed && { opacity: 0.85 }]}
                  testID={`home-task-${task.id}`}
                >
                  <View style={styles.taskHead}>
                    <Text style={[styles.widgetTitle, styles.grow]} numberOfLines={1}>
                      {task.title}
                    </Text>
                    <View style={[styles.badge, { backgroundColor: tone.bg }]}>
                      <Text style={[styles.badgeText, { color: tone.fg }]}>{statusLabel(task.status)}</Text>
                    </View>
                  </View>
                  <View style={styles.taskMeta}>
                    <Kanban size={12} color={colors.muted} />
                    <Text style={styles.widgetMeta} numberOfLines={1}>
                      {task.assignee ?? 'без исполнителя'}
                    </Text>
                  </View>
                </Pressable>
              );
            })}
          </View>
        ) : null}

        {/* ── quick actions ── */}
        <View style={styles.actions}>
          <Action
            icon={<Plus size={20} color={live ? colors.accent : colors.muted} />}
            label="Новый чат"
            onPress={() => void startChat(false)}
            disabled={!live || creating != null}
            busy={creating === 'chat'}
            testID="home-new-chat"
          />
          <Action
            icon={<Mic size={20} color={live ? colors.accent : colors.muted} />}
            label="Диктовка"
            onPress={() => void startChat(true)}
            disabled={!live || creating != null}
            busy={creating === 'dictate'}
            testID="home-dictate"
          />
          <Action
            icon={<SearchIcon size={20} color={colors.accent} />}
            label="Поиск"
            onPress={() => navigation.navigate('Search')}
            testID="home-search-action"
          />
          <Action
            icon={<FolderOpen size={20} color={colors.accent} />}
            label="Проекты"
            onPress={() => navigation.navigate('Projects')}
            testID="home-projects"
          />
        </View>

        {chatError ? <Text style={styles.errorLine}>{chatError}</Text> : null}

        {/* ── «Продолжить»: the three chats the user was just in ── */}
        {chats.length ? (
          <View style={styles.section}>
            <View style={styles.sectionHead}>
              <Text style={styles.sectionTitle}>Продолжить</Text>
              <Pressable onPress={() => navigation.navigate('Sessions')} hitSlop={8} testID="home-list-all">
                <Text style={styles.link}>все чаты</Text>
              </Pressable>
            </View>
            <View style={styles.list}>
              {chats.map((s, i) => (
                <View key={s.id} style={i ? styles.sep : undefined}>
                  <SessionRow
                    s={s}
                    onPress={() => openChat(navigation, { sessionId: s.id, title: sessionTitle(s) })}
                  />
                </View>
              ))}
            </View>
            {!live ? <Text style={styles.cached}>открываются из кэша — ответы уйдут, когда ПК вернётся</Text> : null}
          </View>
        ) : null}

        {/* ── «Проекты»: derived from the sessions we list, so offline it simply disappears ── */}
        {live && projects.length ? (
          <View style={styles.section}>
            <View style={styles.sectionHead}>
              <Text style={styles.sectionTitle}>Проекты</Text>
              <Pressable onPress={() => navigation.navigate('Projects')} hitSlop={8} testID="home-all-projects">
                <Text style={styles.link}>все</Text>
              </Pressable>
            </View>
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.ribbon}>
              {projects.map((p) => (
                <Pressable
                  key={p.slug}
                  onPress={() => navigation.navigate('Project', { slug: p.slug, name: p.name })}
                  style={({ pressed }) => [styles.tile, pressed && { opacity: 0.85 }]}
                  testID={`home-project-${p.slug}`}
                >
                  <FolderOpen size={16} color={p.active ? colors.accent : colors.muted} />
                  <Text style={styles.tileName} numberOfLines={1}>
                    {p.name}
                  </Text>
                  <Text style={[styles.tileMeta, p.active ? styles.tileActive : null]} numberOfLines={1}>
                    {projectLine(p)}
                  </Text>
                </Pressable>
              ))}
            </ScrollView>
          </View>
        ) : null}

        {chats.length === 0 && live && counts.working + counts.waiting + counts.queued === 0 ? (
          <Text style={styles.fresh}>ПК свободен — начните с «Новый чат» или продиктуйте задачу.</Text>
        ) : null}
      </ScrollView>

      <HubSwitcher
        visible={hubsOpen}
        hubs={bridge.hubs}
        activeKey={bridge.activeHubKey}
        onPick={(key) => {
          setHubsOpen(false);
          void bridge.switchHub(key).catch(() => undefined);
        }}
        onPair={() => {
          setHubsOpen(false);
          tabBarOf(navigation)?.navigate('Settings', { screen: 'Pair' });
        }}
        onManage={() => {
          setHubsOpen(false);
          navigation.navigate('Settings');
        }}
        onClose={() => setHubsOpen(false)}
      />
    </SafeAreaView>
  );
}

/** One quick-action tile: icon above a short label, tap = the action it names. */
function Action(props: {
  icon: React.ReactNode;
  label: string;
  onPress: () => void;
  disabled?: boolean;
  busy?: boolean;
  testID: string;
}) {
  const styles = useThemedStyles(makeStyles);
  const colors = usePalette();
  return (
    <Pressable
      onPress={props.onPress}
      disabled={props.disabled}
      style={({ pressed }) => [styles.action, pressed && { backgroundColor: colors.accentSoft }, props.disabled && { opacity: 0.5 }]}
      accessibilityLabel={props.label}
      testID={props.testID}
    >
      {props.busy ? <ActivityIndicator size="small" color={colors.accent} /> : props.icon}
      <Text style={styles.actionLabel} numberOfLines={1}>
        {props.label}
      </Text>
    </Pressable>
  );
}

/**
 * The offline / unpaired card. Tailscale is the whole trick of this product: the PC is at home, the
 * phone is on mobile data, and the two meet on the tailnet. So the copy names the fix instead of
 * showing a spinner or empty lists.
 */
function ConnectionCard(props: {
  connection: Connection;
  pcName: string | null;
  activeUrl: string;
  kind: AddressKind | null;
  lastError: string | null;
  hubCount: number;
  busy: boolean;
  onRetry: () => void;
  onPair: () => void;
  onHubs: () => void;
  onCachedChats: () => void;
}) {
  const styles = useThemedStyles(makeStyles);
  const colors = usePalette();
  const { connection } = props;
  const unpaired = connection === 'unpaired';

  return (
    <View style={styles.offlineCard} testID="home-offline">
      <View style={styles.offlineHead}>
        <WifiOff size={18} color={colors.warnText} />
        <Text style={styles.offlineTitle}>
          {unpaired
            ? 'Телефон не привязан к ПК'
            : connection === 'revoked'
              ? `${props.pcName ?? 'ПК'} больше не принимает этот телефон`
              : connection === 'connecting'
                ? `Подключаюсь к ${props.pcName ?? 'ПК'}…`
                : `Нет связи с ${props.pcName ?? 'ПК'}`}
        </Text>
      </View>

      {unpaired || connection === 'revoked' ? (
        <Text style={styles.offlineText}>
          На компьютере откройте Hermes → «Телефон» и создайте код привязки, затем отсканируйте его здесь. Код
          действует пару минут и только на этом ПК.
        </Text>
      ) : (
        <>
          <Text style={styles.offlineText}>
            ПК выключен, спит или недоступен из этой сети. Если вы не дома — поднимите Tailscale на телефоне и на
            ПК: мост работает через адрес в хвостовой сети, обычный мобильный интернет до домашнего IP не дойдёт.
          </Text>
          {props.activeUrl ? (
            <Text style={styles.offlineMeta} numberOfLines={1}>
              Сейчас пробую {props.activeUrl}
              {props.kind === 'lan' ? ' (домашний Wi-Fi)' : props.kind === 'tailscale' ? ' (Tailscale)' : props.kind ? ' (имя в сети)' : ''}
            </Text>
          ) : null}
        </>
      )}

      {props.lastError ? (
        <Text style={styles.offlineError} numberOfLines={3}>
          {props.lastError}
        </Text>
      ) : null}

      <View style={styles.offlineActions}>
        {unpaired || connection === 'revoked' ? (
          <Pressable style={styles.primaryBtn} onPress={props.onPair} testID="home-pair">
            <Text style={styles.primaryBtnText}>Привязать телефон</Text>
          </Pressable>
        ) : (
          <Pressable style={styles.primaryBtn} onPress={props.onRetry} disabled={props.busy} testID="home-retry">
            {props.busy ? (
              <ActivityIndicator size="small" color={colors.onDark} />
            ) : (
              <Text style={styles.primaryBtnText}>Проверить снова</Text>
            )}
          </Pressable>
        )}
        {props.hubCount > 1 ? (
          <Pressable style={styles.ghostBtn} onPress={props.onHubs} testID="home-other-pc">
            <Text style={styles.ghostBtnText}>Другой ПК</Text>
          </Pressable>
        ) : null}
        {props.hubCount === 1 ? (
          <Pressable style={styles.ghostBtn} onPress={props.onCachedChats} testID="home-cached-chats">
            <List size={14} color={colors.text} />
            <Text style={styles.ghostBtnText}>Кэш чатов</Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}

const makeStyles = (colors: Palette) => StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.bg },
  content: { paddingBottom: spacing.xl, gap: spacing.md },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.md,
    paddingTop: spacing.sm,
  },
  hubBtn: { flexDirection: 'row', alignItems: 'center', gap: 6, flexShrink: 1 },
  hubText: { flexShrink: 1 },
  hubName: { fontSize: type.sub, fontWeight: weight.semibold, color: colors.text },
  hubSub: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  hubSubText: { fontSize: type.meta, color: colors.muted },
  dot: { width: 8, height: 8, borderRadius: 4 },
  icons: { flexDirection: 'row', alignItems: 'center', gap: spacing.md },

  statusCard: {
    marginHorizontal: spacing.md,
    backgroundColor: colors.surface,
    borderRadius: radii.md,
    padding: spacing.md,
    gap: 2,
  },
  statusRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  counts: { flex: 1, fontSize: type.sub, fontWeight: weight.semibold, color: colors.text },
  statusHint: { fontSize: type.meta, color: colors.muted },

  section: { paddingHorizontal: spacing.md, gap: spacing.xs },
  sectionHead: { flexDirection: 'row', alignItems: 'baseline', justifyContent: 'space-between' },
  sectionTitle: { fontSize: type.section, fontWeight: weight.semibold, color: colors.muted, textTransform: 'uppercase' },
  link: { fontSize: type.meta, color: colors.accent, fontWeight: weight.semibold },
  more: { fontSize: type.meta, color: colors.accent, paddingVertical: 2 },
  list: { backgroundColor: colors.surface, borderRadius: radii.md, overflow: 'hidden' },
  sep: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border },
  cached: { fontSize: 11, color: colors.muted },

  // PC widgets: a two-line row for a scheduled job, a card for a running one — both compact
  // enough that a full screen of Home still fits «Продолжить» and «Проекты» without scrolling far.
  widgetRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, paddingHorizontal: spacing.sm, paddingVertical: 10 },
  widgetBody: { flex: 1, gap: 1 },
  widgetTitle: { fontSize: type.body, fontWeight: weight.semibold, color: colors.text, flexShrink: 1 },
  widgetMeta: { fontSize: 11, color: colors.muted },
  grow: { flex: 1 },
  taskCard: { backgroundColor: colors.surface, borderRadius: radii.md, padding: spacing.sm, gap: 4 },
  taskHead: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
  taskMeta: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  badge: { paddingHorizontal: 8, paddingVertical: 2, borderRadius: radii.pill },
  badgeText: { fontSize: 11, fontWeight: weight.semibold },

  waitCard: {
    backgroundColor: colors.warnSoft,
    borderRadius: radii.md,
    padding: spacing.sm,
    gap: 3,
  },
  waitHead: { flexDirection: 'row', alignItems: 'center', gap: 5 },
  waitKind: { flex: 1, fontSize: 11, color: colors.warnText, fontWeight: weight.semibold, textTransform: 'uppercase' },
  waitTimer: { fontSize: 11, color: colors.warnText, fontVariant: ['tabular-nums'] },
  waitTitle: { fontSize: type.body, fontWeight: weight.semibold, color: colors.text },
  waitBody: { fontSize: type.meta, color: colors.text },

  actions: { flexDirection: 'row', gap: spacing.xs, paddingHorizontal: spacing.md },
  action: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 5,
    minHeight: 66,
    borderRadius: radii.md,
    backgroundColor: colors.surface,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
  },
  actionLabel: { fontSize: 12, color: colors.text, fontWeight: weight.semibold },

  tile: {
    width: 150,
    minHeight: 76,
    backgroundColor: colors.surface,
    borderRadius: radii.md,
    padding: spacing.sm,
    gap: 3,
  },
  tileName: { fontSize: type.body, fontWeight: weight.semibold, color: colors.text },
  tileMeta: { fontSize: 11, color: colors.muted },
  tileActive: { color: colors.accent, fontWeight: weight.semibold },
  ribbon: { gap: spacing.xs, paddingRight: spacing.md },

  fresh: { fontSize: type.meta, color: colors.muted, paddingHorizontal: spacing.md },
  errorLine: { fontSize: type.meta, color: colors.dangerText, paddingHorizontal: spacing.md },

  offlineCard: {
    marginHorizontal: spacing.md,
    backgroundColor: colors.warnSoft,
    borderRadius: radii.md,
    padding: spacing.md,
    gap: spacing.xs,
  },
  offlineHead: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  offlineTitle: { flex: 1, fontSize: type.body, fontWeight: weight.semibold, color: colors.warnText },
  offlineText: { fontSize: type.meta, color: colors.text, lineHeight: 19 },
  offlineMeta: { fontSize: 11, color: colors.muted },
  offlineError: { fontSize: 11, color: colors.dangerText },
  offlineActions: { flexDirection: 'row', gap: spacing.xs, paddingTop: spacing.xxs, flexWrap: 'wrap' },
  primaryBtn: {
    minHeight: 42,
    minWidth: 140,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: spacing.md,
    borderRadius: radii.pill,
    backgroundColor: colors.accent,
  },
  primaryBtnText: { fontSize: type.meta, fontWeight: weight.semibold, color: colors.onDark },
  ghostBtn: {
    minHeight: 42,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingHorizontal: spacing.md,
    borderRadius: radii.pill,
    backgroundColor: colors.surface,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
  },
  ghostBtnText: { fontSize: type.meta, fontWeight: weight.semibold, color: colors.text },
});
