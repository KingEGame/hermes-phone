import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Switch, Text, View } from 'react-native';
import { WebView, type WebViewMessageEvent } from 'react-native-webview';
import type { BridgeClient } from '../bridge/client';
import { describeError } from '../bridge/errors';
import type { MemoryGraphResponse } from '../bridge/types';
import { GRAPH_HTML } from '../memory/graphHtml';
import {
  GRAPH_ORIGIN_WHITELIST,
  allowNavigation,
  dataMessage,
  filterMessage,
  graphRequest,
  graphSummary,
  highlightMessage,
  parseGraphEvent,
  parseGraphResponse,
  projectChips,
  toggleProject,
  truncatedNotice,
  visibleHighlightCount,
} from '../memory/graph';
import { radii, spacing, type, weight, usePalette, useThemedStyles, type Palette } from '../theme';

/** The page paints its own dark canvas (the package's palette) whatever the app theme is. */
const GRAPH_BG = '#0f1419';
const SOURCE = { html: GRAPH_HTML };

/**
 * «Память → Граф»: the whole vault as one Supermemory-style graph. RN downloads `/v1/memory/graph` itself
 * (bridge auth stays here — the token never enters the WebView) and hands the JSON to the page by
 * `postMessage`; a tap on a node comes back as `node.tap` and opens the note.
 */
export function MemoryGraphView({
  client,
  pcName,
  highlightIds,
  onOpenNote,
}: {
  client: BridgeClient;
  pcName?: string | null;
  /** Graph document ids (`note:<id>`) the search matched; [] clears the highlight. */
  highlightIds: string[];
  onOpenNote: (id: string) => void;
}) {
  const styles = useThemedStyles(makeStyles);
  const colors = usePalette();
  const web = useRef<WebView>(null);
  const [showForgotten, setShowForgotten] = useState(false);
  const [graph, setGraph] = useState<MemoryGraphResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pageError, setPageError] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const [tick, setTick] = useState(0);
  /** Bumped when Android kills the WebView's render process: remounting boots a fresh page. */
  const [mount, setMount] = useState(0);

  // Download the graph. A new request (archive switch, retry) cancels the old one; the old graph stays on
  // screen meanwhile so the toggle does not blank the canvas.
  useEffect(() => {
    const ctrl = new AbortController();
    setError(null);
    client.memoryGraph(graphRequest(showForgotten), ctrl.signal).then(
      (res) => {
        if (!ctrl.signal.aborted) setGraph(parseGraphResponse(res));
      },
      (err) => {
        if (ctrl.signal.aborted) return;
        if ((err as { code?: string } | null)?.code === 'ABORTED') return;
        setError(describeError(err, pcName));
      },
    );
    return () => ctrl.abort();
  }, [client, pcName, showForgotten, tick]);

  const chips = useMemo(() => (graph ? projectChips(graph.documents) : []), [graph]);
  // A chip can vanish when the archive is switched off; do not keep filtering by a project that is not there.
  useEffect(() => {
    if (!graph) return;
    const present = new Set(chips.map((c) => c.key));
    setSelected((cur) => (cur.every((k) => present.has(k)) ? cur : cur.filter((k) => present.has(k))));
  }, [graph, chips]);

  // Push state into the page once it said `ready`: data first, then the filter and the highlight on top.
  useEffect(() => {
    if (ready && graph && graph.documents.length > 0) web.current?.postMessage(dataMessage(graph));
  }, [ready, graph]);
  useEffect(() => {
    if (ready) web.current?.postMessage(filterMessage(selected));
  }, [ready, selected, graph]);
  useEffect(() => {
    if (ready) web.current?.postMessage(highlightMessage(highlightIds));
  }, [ready, highlightIds, graph, selected]);

  const onMessage = useCallback(
    (e: WebViewMessageEvent) => {
      const msg = parseGraphEvent(e.nativeEvent.data);
      if (!msg) return;
      if (msg.type === 'ready') {
        setReady(true);
        setPageError(null);
      } else if (msg.type === 'node.tap') onOpenNote(msg.id);
      else setPageError(msg.message);
    },
    [onOpenNote],
  );

  const lost = useCallback(() => {
    setReady(false);
    setMount((n) => n + 1);
  }, []);

  const empty = graph != null && (!graph.available || graph.documents.length === 0);
  const notice = graph ? truncatedNotice(graph) : null;
  const matched = graph ? visibleHighlightCount(highlightIds, graph.documents) : 0;

  return (
    <View style={styles.root} testID="memory-graph">
      <View style={styles.toolbar}>
        <View style={styles.row}>
          <Text style={styles.summary} numberOfLines={1}>
            {graph ? (graph.available ? graphSummary(graph) : 'Памяти на ПК пока нет') : 'Граф загружается…'}
          </Text>
          <Text style={styles.toggleLabel}>Показать забытое</Text>
          <Switch
            value={showForgotten}
            onValueChange={setShowForgotten}
            trackColor={{ true: colors.accent, false: colors.borderStrong }}
            thumbColor={colors.surface}
            testID="memory-graph-forgotten"
          />
        </View>
        {chips.length > 0 ? (
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.chips} keyboardShouldPersistTaps="handled">
            <Pressable
              onPress={() => setSelected([])}
              style={[styles.chip, selected.length === 0 && styles.chipOn]}
              accessibilityRole="button"
              testID="memory-chip-all"
            >
              <Text style={[styles.chipText, selected.length === 0 && styles.chipTextOn]}>Все</Text>
            </Pressable>
            {chips.map((chip) => {
              const on = selected.includes(chip.key);
              return (
                <Pressable
                  key={chip.key}
                  onPress={() => setSelected((cur) => toggleProject(cur, chip.key))}
                  style={[styles.chip, on && styles.chipOn]}
                  accessibilityRole="button"
                  accessibilityState={{ selected: on }}
                  testID={`memory-chip-${chip.key}`}
                >
                  <Text style={[styles.chipText, on && styles.chipTextOn]} numberOfLines={1}>
                    {chip.label} · {chip.count}
                  </Text>
                </Pressable>
              );
            })}
          </ScrollView>
        ) : null}
        {notice ? (
          <Text style={styles.notice} testID="memory-graph-truncated">
            {notice}
          </Text>
        ) : null}
        {highlightIds.length > 0 && graph ? (
          <Text style={styles.hint}>{matched > 0 ? `Найдено на графе: ${matched}` : 'По запросу на графе ничего нет'}</Text>
        ) : null}
        {pageError ? <Text style={styles.notice}>Граф сообщил об ошибке: {pageError}</Text> : null}
      </View>

      <View style={styles.canvas}>
        <WebView
          key={mount}
          ref={web}
          source={SOURCE}
          originWhitelist={GRAPH_ORIGIN_WHITELIST}
          onShouldStartLoadWithRequest={(req) => allowNavigation(req.url)}
          onMessage={onMessage}
          onRenderProcessGone={lost}
          onContentProcessDidTerminate={lost}
          javaScriptEnabled
          domStorageEnabled={false}
          allowFileAccess={false}
          allowFileAccessFromFileURLs={false}
          allowUniversalAccessFromFileURLs={false}
          mixedContentMode="never"
          setSupportMultipleWindows={false}
          thirdPartyCookiesEnabled={false}
          sharedCookiesEnabled={false}
          cacheEnabled={false}
          scrollEnabled={false}
          overScrollMode="never"
          bounces={false}
          // Pinch / drag / double tap belong to the graph on the page, never to the WebView or a parent:
          // no page-level zoom (the viewport also says user-scalable=no), no scroll chaining.
          scalesPageToFit={false}
          setBuiltInZoomControls={false}
          setDisplayZoomControls={false}
          textZoom={100}
          nestedScrollEnabled={false}
          androidLayerType="hardware"
          style={styles.web}
          containerStyle={styles.web}
          testID="memory-graph-webview"
        />
        {error && !graph ? (
          <View style={styles.overlay}>
            <Text style={styles.overlayError}>{error}</Text>
            <Pressable onPress={() => setTick((n) => n + 1)} hitSlop={8} testID="memory-graph-retry">
              <Text style={styles.retry}>Повторить</Text>
            </Pressable>
          </View>
        ) : empty ? (
          <View style={styles.overlay}>
            <Text style={styles.overlayTitle}>{graph && !graph.available ? 'На этом ПК пока нет памяти.' : 'В памяти пока нет заметок.'}</Text>
            <Text style={styles.overlayHint}>
              Граф строится из заметок, которые Hermes сохраняет после сессий. Когда их станет несколько, они появятся здесь.
            </Text>
          </View>
        ) : !graph || !ready ? (
          <View style={styles.overlay} pointerEvents="none">
            <ActivityIndicator color={colors.accent} />
            <Text style={styles.overlayHint}>Собираем граф памяти…</Text>
          </View>
        ) : null}
        {error && graph ? (
          <View style={styles.toast}>
            <Text style={styles.toastText} numberOfLines={3}>
              {error}
            </Text>
            <Pressable onPress={() => setTick((n) => n + 1)} hitSlop={8}>
              <Text style={styles.retry}>Повторить</Text>
            </Pressable>
          </View>
        ) : null}
      </View>
    </View>
  );
}

const makeStyles = (colors: Palette) => StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.bg },
  toolbar: { paddingHorizontal: spacing.md, paddingBottom: spacing.xs, gap: spacing.xs },
  row: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
  summary: { flex: 1, fontSize: type.meta, color: colors.muted },
  toggleLabel: { fontSize: type.meta, color: colors.text },
  chips: { gap: spacing.xs, paddingVertical: 2 },
  chip: {
    paddingHorizontal: spacing.sm,
    minHeight: 32,
    justifyContent: 'center',
    borderRadius: radii.pill,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
    maxWidth: 220,
  },
  chipOn: { backgroundColor: colors.accentSoft, borderColor: colors.accentBorder },
  chipText: { fontSize: type.chip, color: colors.text },
  chipTextOn: { color: colors.accent, fontWeight: weight.semibold },
  notice: { fontSize: type.meta, lineHeight: 18, color: colors.warnText, backgroundColor: colors.warnSoft, padding: spacing.xs, borderRadius: radii.sm },
  hint: { fontSize: type.meta, color: colors.muted },
  canvas: { flex: 1, backgroundColor: GRAPH_BG },
  web: { flex: 1, backgroundColor: GRAPH_BG },
  overlay: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: GRAPH_BG,
    alignItems: 'center',
    justifyContent: 'center',
    padding: spacing.xl,
    gap: spacing.xs,
  },
  overlayTitle: { color: '#e2e8f0', fontSize: type.body, fontWeight: weight.semibold, textAlign: 'center' },
  overlayHint: { color: '#94a3b8', fontSize: type.meta, lineHeight: 18, textAlign: 'center' },
  overlayError: { color: '#fca5a5', fontSize: type.meta, lineHeight: 18, textAlign: 'center' },
  retry: { color: '#7dd3a8', fontSize: type.meta, fontWeight: weight.semibold },
  toast: {
    position: 'absolute',
    left: spacing.md,
    right: spacing.md,
    bottom: spacing.md,
    backgroundColor: 'rgba(15,20,25,0.92)',
    borderRadius: radii.sm,
    padding: spacing.sm,
    gap: 4,
  },
  toastText: { color: '#fca5a5', fontSize: type.meta, lineHeight: 18 },
});
