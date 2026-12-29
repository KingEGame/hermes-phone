import React, { useEffect, useLayoutEffect, useMemo, useState } from 'react';
import { ActivityIndicator, FlatList, Pressable, RefreshControl, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { ChevronDown, Clock, FolderOpen, HelpCircle, House, Plus, Search as SearchIcon, Settings, Smartphone } from 'lucide-react-native';
import { useBridge, type Connection } from '../bridge/BridgeProvider';
import { oneLine, relativeTime, sessionTitle, sourceLabel } from '../bridge/format';
import { contextLabel } from '../bridge/projectContext';
import { describeError } from '../bridge/errors';
import type { Session } from '../bridge/types';
import { buildAutoGroups, groupKey, isAuto } from '../bridge/autoGroups';
import type { ScreenProps } from '../navigation/types';
import { tabBarOf } from '../navigation/crossTab';
import { HubSwitcher } from '../components/HubSwitcher';
import { nextExpiry, sessionBadge, SESSION_BADGE_LABEL } from '../chat/status';
import { radii, spacing, type, weight, usePalette, useThemedStyles, type Palette } from '../theme';

type Filter = 'all' | 'phone' | 'working' | 'auto';

const connMap = (colors: Palette): Record<Connection, { label: string; color: string }> => ({
  online: { label: 'Live', color: colors.healthy },
  connecting: { label: 'Connecting…', color: colors.degraded },
  offline: { label: 'Offline', color: colors.down },
  revoked: { label: 'Pair again', color: colors.down },
  unpaired: { label: 'Not paired', color: colors.muted },
});

export function SessionsScreen({ navigation }: ScreenProps<'Sessions'>) {
  const styles = useThemedStyles(makeStyles);
  const colors = usePalette();
  const bridge = useBridge();
  const [filter, setFilter] = useState<Filter>('all');
  const [refreshing, setRefreshing] = useState(false);
  const [creating, setCreating] = useState(false);
  // «New chat» can be refused (404 PROJECT_NOT_FOUND, PC unreachable): say why, like Home does.
  const [chatError, setChatError] = useState<string | null>(null);
  const [hubsOpen, setHubsOpen] = useState(false);
  const [group, setGroup] = useState<string | null>(null);
  const conn = connMap(colors)[bridge.connection];

  useLayoutEffect(() => {
    navigation.setOptions({
      headerTitle: () => (
        <Pressable
          onPress={() => setHubsOpen(true)}
          style={styles.hTitleBtn}
          hitSlop={8}
          accessibilityLabel="Switch computer"
          testID="hub-switcher"
        >
          <View>
            <Text style={styles.hTitle}>{bridge.pairing.pcName ?? 'Hermes'}</Text>
            <View style={styles.hSub}>
              <View style={[styles.dot, { backgroundColor: conn.color }]} />
              <Text style={styles.hSubText}>{conn.label}</Text>
              {bridge.hubs.length > 1 ? (
                <Text style={styles.hSubText}>· {bridge.hubs.length} PCs</Text>
              ) : null}
            </View>
          </View>
          <ChevronDown size={16} color={colors.muted} />
        </Pressable>
      ),
      headerRight: () => (
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
          <Pressable onPress={() => tabBarOf(navigation)?.navigate('Home', { screen: 'Search' })} hitSlop={10} testID="open-search">
            <SearchIcon size={20} color={colors.text} />
          </Pressable>
          <Pressable onPress={() => tabBarOf(navigation)?.navigate('Home', { screen: 'Mate' })} hitSlop={10}>
            <Smartphone size={20} color={colors.muted} />
          </Pressable>
          <Pressable onPress={() => navigation.navigate('Settings')} hitSlop={10} testID="open-settings">
            <Settings size={22} color={colors.text} />
          </Pressable>
        </View>
      ),
      // Reached from Home the stack has a back arrow; opened by deep link (`hermes-phone://sessions`)
      // it does not, so a Home button stands in for it instead of leaving the user stranded.
      ...(navigation.canGoBack()
        ? {}
        : {
            headerLeft: () => (
              <Pressable onPress={() => navigation.navigate('Home')} hitSlop={10} testID="sessions-home">
                <House size={22} color={colors.text} />
              </Pressable>
            ),
          }),
    });
  }, [navigation, bridge.pairing.pcName, bridge.hubs.length, conn.label, conn.color]);

  const groups = useMemo(() => buildAutoGroups(bridge.mirror.sessions), [bridge.mirror.sessions]);
  const autoCount = useMemo(() => groups.reduce((n, g) => n + g.count, 0), [groups]);
  const items = useMemo(() => {
    const all = bridge.mirror.sessions;
    if (filter === 'auto') return group ? all.filter((s) => isAuto(s) && groupKey(s) === group) : [];
    // Automatic chats (cron, kanban, subagents) live behind the «Auto» chip, not in the main list.
    const own = all.filter((s) => !isAuto(s));
    if (filter === 'phone') return own.filter((s) => s.source === 'phone');
    if (filter === 'working') return all.filter((s) => s.status === 'working');
    return own;
  }, [bridge.mirror.sessions, filter, group]);
  const showCards = filter === 'auto' && !group;
  const workingCount = useMemo(
    () => bridge.mirror.sessions.filter((s) => s.status === 'working').length,
    [bridge.mirror.sessions],
  );

  const onRefresh = async () => {
    setRefreshing(true);
    await bridge.refreshSessions();
    setRefreshing(false);
  };

  const startChat = async () => {
    setCreating(true);
    setChatError(null);
    try {
      // Same context as Home: a chat started from the list continues in the project last opened.
      const project = contextLabel(bridge.currentProject);
      const chatId = await bridge.newChat();
      navigation.navigate('Chat', {
        chatId,
        title: project ? `New chat · ${project}` : 'New chat',
        project,
      });
    } catch (err) {
      setChatError(describeError(err, bridge.pairing.pcName));
    } finally {
      setCreating(false);
    }
  };

  return (
    <SafeAreaView style={styles.root} edges={['bottom']}>
      {chatError ? (
        <Pressable style={styles.banner} onPress={() => setChatError(null)}>
          <Text style={styles.bannerText}>{chatError}</Text>
        </Pressable>
      ) : null}
      {bridge.connection === 'revoked' ? (
        <Pressable style={styles.banner} onPress={() => tabBarOf(navigation)?.navigate('Settings', { screen: 'Pair' })}>
          <Text style={styles.bannerText}>The PC no longer accepts this phone. Tap to pair again.</Text>
        </Pressable>
      ) : bridge.connection === 'offline' && bridge.lastError ? (
        <View style={styles.banner}>
          <Text style={styles.bannerText}>{bridge.lastError}</Text>
        </View>
      ) : null}

      <View style={styles.filters}>
        <Pressable onPress={() => tabBarOf(navigation)?.navigate('Home', { screen: 'Projects' })} style={styles.chip} testID="open-projects">
          <View style={styles.chipRow}>
            <FolderOpen size={14} color={colors.muted} />
            <Text style={styles.chipText}>Projects</Text>
          </View>
        </Pressable>
        {(['all', 'phone', 'working', 'auto'] as Filter[]).map((f) => (
          <Pressable
            key={f}
            onPress={() => {
              setFilter(f);
              setGroup(null);
            }}
            style={[styles.chip, filter === f && styles.chipOn]}
            testID={`filter-${f}`}
          >
            <Text style={[styles.chipText, filter === f && styles.chipTextOn]}>
              {f === 'all' ? 'All' : f === 'phone' ? 'From phone' : f === 'auto' ? `Auto${autoCount ? ` · ${autoCount}` : ''}` : `Working${workingCount ? ` · ${workingCount}` : ''}`}
            </Text>
          </Pressable>
        ))}
      </View>

      {filter === 'auto' && group ? (
        <Pressable onPress={() => setGroup(null)} style={styles.back} testID="auto-back">
          <Text style={styles.chipTextOn}>‹ Auto groups</Text>
        </Pressable>
      ) : null}
      {showCards ? (
        <FlatList
          data={groups}
          keyExtractor={(g) => g.key}
          refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} />}
          onEndReached={() => {
            if (bridge.hasMoreSessions) void bridge.loadOlderSessions();
          }}
          contentContainerStyle={{ padding: spacing.md, gap: spacing.sm, paddingBottom: 96 }}
          ListEmptyComponent={
            <View style={styles.empty}>
              <Text style={styles.emptyText}>No automatic chats.</Text>
            </View>
          }
          renderItem={({ item: g }) => (
            <Pressable onPress={() => setGroup(g.key)} style={styles.card} testID="auto-card">
              <Text style={styles.rowTitle} numberOfLines={2}>{g.label}</Text>
              <View style={styles.rowBottom}>
                <View style={styles.badge}><Text style={styles.badgeText}>{sourceLabel(g.source)}</Text></View>
                <Text style={styles.preview}>{g.count} chats{g.working ? ` · ${g.working} working` : ''}</Text>
                <Text style={styles.rowTime}>{relativeTime(g.latest)}</Text>
              </View>
            </Pressable>
          )}
        />
      ) : (
      <FlatList
        data={items}
        keyExtractor={(s) => s.id}
        renderItem={({ item }) => (
          <SessionRow
            s={item}
            onPress={() => navigation.navigate('Chat', { sessionId: item.id, title: sessionTitle(item) })}
          />
        )}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} />}
        onEndReachedThreshold={0.5}
        onEndReached={() => {
          if ((filter === 'all' || filter === 'auto') && bridge.hasMoreSessions) void bridge.loadOlderSessions();
        }}
        ItemSeparatorComponent={() => <View style={styles.sep} />}
        ListEmptyComponent={
          <View style={styles.empty}>
            {bridge.connection === 'connecting' ? (
              <ActivityIndicator color={colors.accent} />
            ) : (
              <Text style={styles.emptyText}>
                {filter === 'working' ? 'Nothing is running right now.' : 'No sessions yet. Start one below.'}
              </Text>
            )}
          </View>
        }
        contentContainerStyle={{ paddingBottom: 96 }}
      />
      )}

      <Pressable
        style={[styles.fab, creating && { opacity: 0.6 }]}
        onPress={() => void startChat()}
        disabled={creating || bridge.connection === 'revoked'}
        testID="new-chat"
      >
        <Plus size={20} color={colors.onDark} />
        <Text style={styles.fabText}>New chat</Text>
      </Pressable>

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

export function SessionRow({ s, onPress, hideProject }: { s: Session; onPress: () => void; hideProject?: boolean }) {
  const styles = useThemedStyles(makeStyles);
  const colors = usePalette();
  const badge = useSessionBadge(s);
  return (
    <Pressable onPress={onPress} style={({ pressed }) => [styles.row, pressed && { backgroundColor: colors.surfaceMuted }]}>
      <View style={styles.rowTop}>
        <Text style={styles.rowTitle} numberOfLines={1}>
          {sessionTitle(s)}
        </Text>
        <Text style={styles.rowTime}>{relativeTime(s.updatedAt)}</Text>
      </View>
      <View style={styles.rowBottom}>
        <View style={[styles.badge, s.source === 'phone' && styles.badgePhone]}>
          <Text style={[styles.badgeText, s.source === 'phone' && styles.badgeTextPhone]}>{sourceLabel(s.source)}</Text>
        </View>
        {s.project && !hideProject ? (
          <View style={styles.badge}>
            <Text style={styles.badgeText} numberOfLines={1}>
              {s.project.name}
            </Text>
          </View>
        ) : null}
        {badge === 'waiting' ? (
          <View style={[styles.state, styles.wait]} testID={`badge-waiting-${s.id}`}>
            <HelpCircle size={13} color={colors.warnText} />
            <Text style={[styles.stateText, styles.waitText]}>{SESSION_BADGE_LABEL.waiting}</Text>
          </View>
        ) : badge === 'expired' ? (
          <View style={[styles.state, styles.expired]} testID={`badge-expired-${s.id}`}>
            <Clock size={13} color={colors.muted} />
            <Text style={[styles.stateText, styles.expiredText]}>{SESSION_BADGE_LABEL.expired}</Text>
          </View>
        ) : badge === 'working' ? (
          <View style={styles.workingWrap} testID={`badge-working-${s.id}`}>
            <ActivityIndicator size="small" color={colors.accent} />
            <Text style={styles.working}>{SESSION_BADGE_LABEL.working}</Text>
          </View>
        ) : (
          <Text style={styles.preview} numberOfLines={1}>
            {s.lastRole === 'user' ? 'You: ' : ''}
            {oneLine(s.preview) || `${s.messageCount} messages`}
          </Text>
        )}
      </View>
    </Pressable>
  );
}

/**
 * The row's badge, re-evaluated when the card's deadline passes: without this the row would keep
 * saying "ждёт ответа" until the next socket frame arrived.
 */
function useSessionBadge(s: Session) {
  const bridge = useBridge();
  const [now, setNow] = useState(() => Date.now());
  const deadline = nextExpiry(bridge.mirror, s, now);
  useEffect(() => {
    if (!deadline) return;
    const ms = Math.min(Math.max(0, deadline * 1000 - Date.now()) + 250, 60_000);
    const t = setTimeout(() => setNow(Date.now()), ms);
    return () => clearTimeout(t);
  }, [deadline, now]);
  return useMemo(() => sessionBadge(bridge.mirror, s, now), [bridge.mirror, s, now]);
}

const makeStyles = (colors: Palette) => StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.bg },
  hTitleBtn: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  hTitle: { fontSize: type.body, fontWeight: weight.semibold, color: colors.text },
  hSub: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  hSubText: { fontSize: type.meta, color: colors.muted },
  dot: { width: 8, height: 8, borderRadius: 4 },
  banner: { backgroundColor: colors.warnSoft, padding: spacing.sm, paddingHorizontal: spacing.md },
  bannerText: { color: colors.warnText, fontSize: type.meta, lineHeight: 18 },
  filters: { flexDirection: 'row', gap: spacing.xs, padding: spacing.md, paddingBottom: spacing.xs },
  chip: {
    paddingHorizontal: spacing.sm,
    paddingVertical: 6,
    borderRadius: radii.pill,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
  },
  chipRow: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  chipOn: { backgroundColor: colors.accentSoft, borderColor: colors.accentBorder },
  chipText: { fontSize: type.chip, color: colors.muted, fontWeight: weight.semibold },
  chipTextOn: { color: colors.accent },
  row: { paddingHorizontal: spacing.md, paddingVertical: spacing.sm, backgroundColor: colors.surface, gap: 6 },
  rowTop: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  rowTitle: { flex: 1, fontSize: type.body, fontWeight: weight.semibold, color: colors.text },
  rowTime: { fontSize: type.meta, color: colors.muted },
  rowBottom: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
  badge: { paddingHorizontal: 8, paddingVertical: 2, borderRadius: radii.pill, backgroundColor: colors.surfaceMuted },
  badgePhone: { backgroundColor: colors.accentSoft },
  badgeText: { fontSize: 12, color: colors.muted, fontWeight: weight.semibold },
  badgeTextPhone: { color: colors.accent },
  preview: { flex: 1, fontSize: type.meta, color: colors.muted },
  workingWrap: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  working: { fontSize: type.meta, color: colors.accent, fontWeight: weight.semibold },
  /** "Кого-то ждут" — the one row state that asks the user to act, so it gets a soft warning fill. */
  state: { flexDirection: 'row', alignItems: 'center', gap: 4, paddingHorizontal: 8, paddingVertical: 2, borderRadius: radii.pill },
  stateText: { fontSize: 12, fontWeight: weight.semibold },
  wait: { backgroundColor: colors.warnSoft },
  waitText: { color: colors.warnText },
  expired: { backgroundColor: colors.surfaceMuted },
  expiredText: { color: colors.muted },
  back: { paddingHorizontal: spacing.md, paddingVertical: spacing.xs },
  card: { backgroundColor: colors.surface, borderRadius: radii.md ?? 12, borderWidth: 1, borderColor: colors.border, padding: spacing.md, gap: 8 },
  sep: { height: StyleSheet.hairlineWidth, backgroundColor: colors.border },
  empty: { padding: spacing.xl, alignItems: 'center' },
  emptyText: { color: colors.muted, fontSize: type.body },
  fab: {
    position: 'absolute',
    right: spacing.md,
    bottom: spacing.lg,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    backgroundColor: colors.accent,
    borderRadius: radii.pill,
    paddingHorizontal: spacing.md,
    minHeight: 48,
    elevation: 3,
  },
  fabText: { color: colors.onDark, fontSize: type.body, fontWeight: weight.semibold },
});
