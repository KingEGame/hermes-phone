/**
 * «Память»: what Hermes already knows about X, read straight from the PC's brain vault
 * (`GET /v1/memory/search`). One search box, one card per note — the matching line with the query
 * highlighted, the note's project and day underneath. A «Список | Граф» switch swaps the list for the
 * whole vault drawn as one graph (`MemoryGraphView`, a WebView page); the search then lights up the notes
 * it found, and a tap on a node opens the note (`MemoryNoteSheet`). Read-only by design: nothing here can change
 * the owner's memory, and the screen is reachable only on a paired phone (normal bridge auth).
 */
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, FlatList, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Search as SearchIcon, X } from 'lucide-react-native';
import { useBridge } from '../bridge/BridgeProvider';
import { describeError } from '../bridge/errors';
import type { MemoryResponse } from '../bridge/types';
import { MemoryGraphView } from '../components/MemoryGraphView';
import { MemoryNoteSheet } from '../components/MemoryNoteSheet';
import { highlightIds } from '../memory/graph';
import {
  memoryMeta,
  parseMemoryResponse,
  toMemoryCards,
  type MemoryCard,
} from '../memory/results';
import type { ScreenProps } from '../navigation/types';
import { radii, spacing, type, weight, usePalette, useThemedStyles, type Palette } from '../theme';

const DEBOUNCE_MS = 350;
/** The PC ranks by relevance across the whole vault; one page is plenty on a phone. */
const LIMIT = 40;

export function MemoryScreen(_props: ScreenProps<'Memory'>) {
  const styles = useThemedStyles(makeStyles);
  const colors = usePalette();
  const bridge = useBridge();
  const [query, setQuery] = useState('');
  const [page, setPage] = useState<MemoryResponse | null>(null);
  const [searched, setSearched] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Bumped by "Try again" so the debounce effect re-runs the same query. */
  const [tick, setTick] = useState(0);
  /** Only the newest request may touch state — typing faster than the PC answers is normal. */
  const requestId = useRef(0);
  /** «Список | Граф»: the same search box drives both — the graph lights up the notes it found. */
  const [mode, setMode] = useState<'list' | 'graph'>('list');
  /** The note a graph tap opened (`note:<id>`). */
  const [openNote, setOpenNote] = useState<string | null>(null);

  useEffect(() => {
    const q = query.trim();
    const id = ++requestId.current;
    if (!q) {
      setPage(null);
      setSearched(null);
      setError(null);
      setLoading(false);
      return;
    }
    setLoading(true);
    const timer = setTimeout(() => {
      void (async () => {
        try {
          const res = await bridge.client.memory(q, { limit: LIMIT });
          if (requestId.current !== id) return;
          setPage(parseMemoryResponse(res));
          setSearched(res.q || q);
          setError(null);
        } catch (err) {
          if (requestId.current !== id) return;
          setPage(null);
          setSearched(q);
          setError(describeError(err, bridge.pairing.pcName));
        } finally {
          if (requestId.current === id) setLoading(false);
        }
      })();
    }, DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [query, tick, bridge.client, bridge.pairing.pcName]);

  const cards = useMemo(() => (page ? toMemoryCards(page) : []), [page]);
  const highlighted = useMemo(() => highlightIds(cards.map((c) => c.id)), [cards]);
  const typed = query.trim();
  const unavailable = page != null && !page.available;

  const renderCard = ({ item }: { item: MemoryCard }) => (
    <View style={styles.card} testID={`memory-card-${item.id}`}>
      <Text style={styles.cardTitle} numberOfLines={3}>
        {item.title}
      </Text>
      <Text style={styles.snippet} numberOfLines={5}>
        {item.spans.map((span, i) =>
          span.match ? (
            <Text key={i} style={styles.mark}>
              {span.text}
            </Text>
          ) : (
            span.text
          ),
        )}
      </Text>
      <Text style={styles.meta} numberOfLines={1}>
        {memoryMeta(item)}
      </Text>
      <Text style={styles.noteId} numberOfLines={1}>
        {item.id}
      </Text>
    </View>
  );

  return (
    <SafeAreaView style={styles.root} edges={['bottom']}>
      <View style={styles.searchBar}>
        <SearchIcon size={18} color={colors.muted} />
        <TextInput
          style={styles.input}
          value={query}
          onChangeText={setQuery}
          placeholder="What does Hermes know about…"
          placeholderTextColor={colors.muted}
          autoFocus
          autoCorrect={false}
          autoCapitalize="none"
          returnKeyType="search"
          testID="memory-input"
        />
        {query ? (
          <Pressable onPress={() => setQuery('')} hitSlop={10} testID="memory-clear">
            <X size={18} color={colors.muted} />
          </Pressable>
        ) : null}
      </View>

      <View style={styles.modes} accessibilityRole="tablist">
        {(['list', 'graph'] as const).map((m) => (
          <Pressable
            key={m}
            onPress={() => setMode(m)}
            style={[styles.mode, mode === m && styles.modeOn]}
            accessibilityRole="tab"
            accessibilityState={{ selected: mode === m }}
            testID={`memory-mode-${m}`}
          >
            <Text style={[styles.modeText, mode === m && styles.modeTextOn]}>{m === 'list' ? 'Список' : 'Граф'}</Text>
          </Pressable>
        ))}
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

      {mode === 'graph' ? (
        <MemoryGraphView
          client={bridge.client}
          pcName={bridge.pairing.pcName}
          highlightIds={highlighted}
          onOpenNote={setOpenNote}
        />
      ) : (
      <FlatList
        data={cards}
        keyExtractor={(card) => card.id}
        renderItem={renderCard}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        ItemSeparatorComponent={() => <View style={styles.sep} />}
        ListHeaderComponent={
          cards.length > 0 ? (
            <Text style={styles.count}>
              {cards.length} {cards.length === 1 ? 'note' : 'notes'} on this PC
            </Text>
          ) : null
        }
        ListEmptyComponent={
          <View style={styles.empty}>
            {loading ? (
              <ActivityIndicator color={colors.accent} />
            ) : error ? null : unavailable ? (
              <>
                <Text style={styles.emptyTitle}>No memory on this PC yet.</Text>
                <Text style={styles.emptyHint}>
                  Hermes builds its memory from sessions on the PC. Once it has a few, they show up here.
                </Text>
              </>
            ) : typed ? (
              <>
                <Text style={styles.emptyTitle}>Nothing about “{searched ?? typed}”.</Text>
                <Text style={styles.emptyHint}>
                  Memory holds what Hermes kept from earlier sessions — try a shorter word or a name.
                </Text>
              </>
            ) : (
              <>
                <Text style={styles.emptyTitle}>What Hermes knows.</Text>
                <Text style={styles.emptyHint}>
                  Search the notes the PC kept from earlier work: facts about you and summaries of every
                  project's sessions. Read-only — nothing here changes them.
                </Text>
              </>
            )}
          </View>
        }
        contentContainerStyle={{ paddingBottom: spacing.xxl }}
        testID="memory-list"
      />
      )}
      <MemoryNoteSheet
        noteId={openNote}
        client={bridge.client}
        pcName={bridge.pairing.pcName}
        onClose={() => setOpenNote(null)}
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
  modes: {
    flexDirection: 'row',
    marginHorizontal: spacing.md,
    marginBottom: spacing.xs,
    padding: 3,
    borderRadius: radii.pill,
    backgroundColor: colors.surfaceMuted,
  },
  mode: { flex: 1, minHeight: 36, alignItems: 'center', justifyContent: 'center', borderRadius: radii.pill },
  modeOn: { backgroundColor: colors.surface },
  modeText: { fontSize: type.meta, color: colors.muted },
  modeTextOn: { color: colors.text, fontWeight: weight.semibold },
  banner: {
    backgroundColor: colors.warnSoft,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    gap: spacing.xxs,
  },
  bannerText: { color: colors.warnText, fontSize: type.meta, lineHeight: 18 },
  retry: { color: colors.accent, fontSize: type.meta, fontWeight: weight.semibold },
  count: { paddingHorizontal: spacing.md, paddingBottom: spacing.xs, fontSize: type.meta, color: colors.muted },
  card: {
    backgroundColor: colors.surface,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    gap: 6,
  },
  cardTitle: { fontSize: type.body, fontWeight: weight.semibold, color: colors.text, lineHeight: 22 },
  snippet: { fontSize: type.meta, lineHeight: 18, color: colors.text },
  mark: { backgroundColor: colors.accentSoft, color: colors.accent, fontWeight: weight.semibold },
  meta: { fontSize: 12, color: colors.muted, fontWeight: weight.semibold },
  noteId: { fontSize: 11, color: colors.muted, fontFamily: 'monospace' },
  sep: { height: StyleSheet.hairlineWidth, backgroundColor: colors.border },
  empty: { padding: spacing.xl, alignItems: 'center', gap: spacing.xs },
  emptyTitle: { color: colors.text, fontSize: type.body, textAlign: 'center', fontWeight: weight.semibold },
  emptyHint: { color: colors.muted, fontSize: type.meta, textAlign: 'center', lineHeight: 18 },
});
