/**
 * Search every session on the PC (`GET /v1/search`): debounced query, grouped by session,
 * matched text highlighted, tap opens the chat at that session.
 */
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, SectionList, StyleSheet, Text, TextInput, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Search as SearchIcon, X } from 'lucide-react-native';
import { useBridge } from '../bridge/BridgeProvider';
import { describeError } from '../bridge/errors';
import { relativeTime, sourceLabel } from '../bridge/format';
import type { Role, SearchHit } from '../bridge/types';
import type { ScreenProps } from '../navigation/types';
import { tabBarOf } from '../navigation/crossTab';
import { groupSearchHits, snippetSpans, type SearchGroup } from '../search/results';
import { radii, spacing, type, weight, usePalette, useThemedStyles, type Palette } from '../theme';

const DEBOUNCE_MS = 350;
/** One page is enough for the phone: the PC already ranks by relevance across all sessions. */
const LIMIT = 60;

const ROLE_LABEL: Record<Role, string> = {
  user: 'You',
  assistant: 'Hermes',
  system: 'Hermes',
  tool: 'Tool',
};

export function SearchScreen({ navigation }: ScreenProps<'Search'>) {
  const styles = useThemedStyles(makeStyles);
  const colors = usePalette();
  const bridge = useBridge();
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [searched, setSearched] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Bumped by "Try again" so the debounce effect re-runs the same query. */
  const [tick, setTick] = useState(0);
  /** Only the newest request may touch state — typing faster than the PC answers is normal. */
  const requestId = useRef(0);

  useEffect(() => {
    const q = query.trim();
    const id = ++requestId.current;
    if (!q) {
      setHits([]);
      setSearched(null);
      setError(null);
      setLoading(false);
      return;
    }
    setLoading(true);
    const timer = setTimeout(() => {
      void (async () => {
        try {
          const res = await bridge.client.search(q, { limit: LIMIT });
          if (requestId.current !== id) return;
          setHits(res.items);
          setSearched(res.q || q);
          setError(null);
        } catch (err) {
          if (requestId.current !== id) return;
          setHits([]);
          setSearched(q);
          setError(describeError(err, bridge.pairing.pcName));
        } finally {
          if (requestId.current === id) setLoading(false);
        }
      })();
    }, DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [query, tick, bridge.client, bridge.pairing.pcName]);

  const groups = useMemo(() => groupSearchHits(hits), [hits]);
  const sections = useMemo(() => groups.map((g) => ({ ...g, data: g.hits })), [groups]);
  const typed = query.trim();

  const openHit = (group: SearchGroup) => {
    // Chat lives in the Чаты tab's stack; from Search (Home's stack) it is one tab over.
    tabBarOf(navigation)?.navigate('Sessions', {
      screen: 'Chat',
      params: {
        sessionId: group.sessionId,
        title: group.title,
        project: group.project?.name,
      },
    });
  };

  return (
    <SafeAreaView style={styles.root} edges={['bottom']}>
      <View style={styles.searchBar}>
        <SearchIcon size={18} color={colors.muted} />
        <TextInput
          style={styles.input}
          value={query}
          onChangeText={setQuery}
          placeholder="Search all sessions"
          placeholderTextColor={colors.muted}
          autoFocus
          autoCorrect={false}
          autoCapitalize="none"
          returnKeyType="search"
          testID="search-input"
        />
        {query ? (
          <Pressable onPress={() => setQuery('')} hitSlop={10} testID="search-clear">
            <X size={18} color={colors.muted} />
          </Pressable>
        ) : null}
      </View>

      {error ? (
        <View style={styles.banner}>
          <Text style={styles.bannerText}>{error}</Text>
          {typed ? (
            <Pressable onPress={() => setTick((n) => n + 1)} hitSlop={8}>
              <Text style={styles.retry}>Try again</Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}

      <SectionList
        sections={sections}
        keyExtractor={(hit) => String(hit.messageId)}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        stickySectionHeadersEnabled={false}
        renderSectionHeader={({ section }) => (
          <Pressable
            onPress={() => openHit(section)}
            style={({ pressed }) => [styles.section, pressed && { backgroundColor: colors.surfaceMuted }]}
            testID={`search-session-${section.sessionId}`}
          >
            <View style={styles.sectionTop}>
              <Text style={styles.sectionTitle} numberOfLines={1}>
                {section.title}
              </Text>
              <Text style={styles.sectionTime}>{relativeTime(section.updatedAt)}</Text>
            </View>
            <View style={styles.sectionBadges}>
              <View style={[styles.badge, section.source === 'phone' && styles.badgePhone]}>
                <Text style={[styles.badgeText, section.source === 'phone' && styles.badgeTextPhone]}>
                  {sourceLabel(section.source)}
                </Text>
              </View>
              {section.project ? (
                <View style={styles.badge}>
                  <Text style={styles.badgeText} numberOfLines={1}>
                    {section.project.name}
                  </Text>
                </View>
              ) : null}
              <Text style={styles.hitCount}>
                {section.hits.length} {section.hits.length === 1 ? 'match' : 'matches'}
              </Text>
            </View>
          </Pressable>
        )}
        renderItem={({ item, section }) => (
          <Pressable
            onPress={() => openHit(section)}
            style={({ pressed }) => [styles.hit, pressed && { backgroundColor: colors.surfaceMuted }]}
            testID={`search-hit-${item.messageId}`}
          >
            <View style={styles.hitTop}>
              <Text style={styles.hitRole}>{ROLE_LABEL[item.role] ?? item.role}</Text>
              <Text style={styles.hitTime}>{relativeTime(item.createdAt)}</Text>
            </View>
            <Text style={styles.snippet} numberOfLines={3}>
              {snippetSpans(item.snippet).map((span, i) =>
                span.match ? (
                  <Text key={i} style={styles.mark}>
                    {span.text}
                  </Text>
                ) : (
                  span.text
                ),
              )}
            </Text>
          </Pressable>
        )}
        ItemSeparatorComponent={() => <View style={styles.sep} />}
        ListEmptyComponent={
          <View style={styles.empty}>
            {loading ? (
              <ActivityIndicator color={colors.accent} />
            ) : error ? null : typed ? (
              <>
                <Text style={styles.emptyTitle}>Nothing matches “{searched ?? typed}”.</Text>
                <Text style={styles.emptyHint}>Try a shorter fragment of a word — partial stems work too.</Text>
              </>
            ) : (
              <>
                <Text style={styles.emptyTitle}>Search every session on the PC.</Text>
                <Text style={styles.emptyHint}>Words or fragments; results stay one tap from the chat.</Text>
              </>
            )}
          </View>
        }
        contentContainerStyle={{ paddingBottom: spacing.xxl }}
      />
    </SafeAreaView>
  );
}

const makeStyles = (colors: Palette) => StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.bg },
  searchBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    margin: spacing.md,
    paddingHorizontal: spacing.sm,
    minHeight: 44,
    borderRadius: radii.md,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
  },
  input: { flex: 1, fontSize: type.body, color: colors.text, paddingVertical: spacing.xs },
  banner: {
    backgroundColor: colors.warnSoft,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    gap: spacing.xxs,
  },
  bannerText: { color: colors.warnText, fontSize: type.meta, lineHeight: 18 },
  retry: { color: colors.accent, fontSize: type.meta, fontWeight: weight.semibold },
  section: {
    paddingHorizontal: spacing.md,
    paddingTop: spacing.md,
    paddingBottom: spacing.xs,
    backgroundColor: colors.bg,
    gap: 4,
  },
  sectionTop: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  sectionTitle: { flex: 1, fontSize: type.body, fontWeight: weight.semibold, color: colors.text },
  sectionTime: { fontSize: type.meta, color: colors.muted },
  sectionBadges: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
  badge: { paddingHorizontal: 8, paddingVertical: 2, borderRadius: radii.pill, backgroundColor: colors.surfaceMuted },
  badgePhone: { backgroundColor: colors.accentSoft },
  badgeText: { fontSize: 12, color: colors.muted, fontWeight: weight.semibold },
  badgeTextPhone: { color: colors.accent },
  hitCount: { fontSize: 12, color: colors.muted },
  hit: { paddingHorizontal: spacing.md, paddingVertical: spacing.sm, backgroundColor: colors.surface, gap: 4 },
  hitTop: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  hitRole: { flex: 1, fontSize: 12, color: colors.muted, fontWeight: weight.semibold },
  hitTime: { fontSize: 12, color: colors.muted },
  snippet: { fontSize: type.meta, lineHeight: 18, color: colors.text },
  mark: { backgroundColor: colors.accentSoft, color: colors.accent, fontWeight: weight.semibold },
  sep: { height: StyleSheet.hairlineWidth, backgroundColor: colors.border },
  empty: { padding: spacing.xl, alignItems: 'center', gap: spacing.xs },
  emptyTitle: { color: colors.text, fontSize: type.body, textAlign: 'center', fontWeight: weight.semibold },
  emptyHint: { color: colors.muted, fontSize: type.meta, textAlign: 'center', lineHeight: 18 },
});
