import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { Check, RefreshCw, X } from 'lucide-react-native';
import type { BridgeClient } from '../bridge/client';
import { describeError } from '../bridge/errors';
import {
  REASONING_CHOICES,
  choiceForLevel,
  levelForChoice,
  reasoningLabel,
  wrapReasoning,
  type ReasoningChoice,
  type ReasoningLevel,
} from '../bridge/reasoning';
import type { ModelCatalog, ModelProvider } from '../bridge/types';
import { radii, spacing, type, weight, usePalette, useThemedStyles, type Palette } from '../theme';

interface Props {
  visible: boolean;
  client: BridgeClient;
  /** Chat whose model is being switched (a chat id is enough for a chat that has no session yet). */
  sessionId?: string;
  chatId?: string;
  /** Model name shown before the catalog loads. */
  current: string;
  onClose: () => void;
  onPicked: (pick: { model: string; provider: string; reasoning?: ReasoningLevel }) => Promise<void> | void;
}

type Row = { provider: ModelProvider; model: string; vision?: boolean; reasoning?: boolean };

/**
 * The model pill's sheet: the same provider/model inventory the desktop picker shows, applied to
 * THIS chat (the gateway runs its own `/model … --session`, so guards and overrides stay its job).
 * For models with `capabilities.reasoning` it also carries the thinking depth — three stops
 * (fast / normal / deep) over the gateway's own levels — shown in the header once known.
 */
export function ModelSheet({ visible, client, sessionId, chatId, current, onClose, onPicked }: Props) {
  const styles = useThemedStyles(makeStyles);
  const colors = usePalette();
  const [catalog, setCatalog] = useState<ModelCatalog | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [pickedLevel, setPickedLevel] = useState<ReasoningLevel | null>(null);
  const [levelBusy, setLevelBusy] = useState<ReasoningLevel | null>(null);

  const load = useCallback(
    async (refresh = false) => {
      setLoading(true);
      setError(null);
      try {
        setCatalog(await client.models(sessionId, refresh));
      } catch (err) {
        setError(describeError(err, null));
      } finally {
        setLoading(false);
      }
    },
    [client, sessionId],
  );

  useEffect(() => {
    if (visible) void load(false);
  }, [visible, load]);

  const rows = useMemo<Row[]>(() => {
    const q = query.trim().toLowerCase();
    const out: Row[] = [];
    for (const provider of catalog?.providers ?? []) {
      for (const model of provider.models) {
        const hay = `${provider.name} ${provider.slug} ${model.id}`.toLowerCase();
        if (q && !hay.includes(q)) continue;
        out.push({ provider, model: model.id, vision: model.vision, reasoning: model.reasoning });
      }
    }
    return out;
  }, [catalog, query]);

  const active = catalog?.current.model || current;
  const activeProvider = catalog?.current.provider ?? '';

  // The gateway records the level it applied in the session; until it says anything we show no
  // depth rather than invent one (a fresh chat has whatever the PC's default is).
  const level = pickedLevel ?? wrapReasoning(catalog?.current.reasoning);
  const activeModel = useMemo(() => {
    const providers = catalog?.providers ?? [];
    const inProvider = providers.find((p) => p.slug === activeProvider);
    const exact = inProvider?.models.find((m) => m.id === active);
    if (exact) return exact;
    for (const p of providers) {
      const hit = p.models.find((m) => m.id === active);
      if (hit) return hit;
    }
    return undefined;
  }, [catalog, active, activeProvider]);
  const supportsReasoning = activeModel?.reasoning === true;

  const pick = async (row: Row) => {
    setBusy(`${row.provider.slug}/${row.model}`);
    try {
      // The depth follows the chat, but only onto a model that has one: a non-reasoning model must
      // not carry a `--reasoning` flag the gateway would apply to nothing.
      await onPicked({
        model: row.model,
        provider: row.provider.slug,
        reasoning: row.reasoning && level ? level : undefined,
      });
      onClose();
    } catch (err) {
      setError(describeError(err, null));
    } finally {
      setBusy(null);
    }
  };

  /**
   * Change the depth of the model this chat already runs: the gateway replays `/model <same> …
   * --reasoning <level> --session`, so the level lands in its own session override. Optimistic for
   * the tap, then the catalog's own record decides what the header keeps showing.
   */
  const chooseLevel = async (choice: ReasoningChoice) => {
    if (!active || levelBusy || busy) return;
    const next = levelForChoice(choice);
    const previous = pickedLevel;
    setPickedLevel(next);
    setLevelBusy(next);
    setError(null);
    try {
      // No `provider`: the gateway resolves the model against the route THIS chat already runs, so a
      // level change can never drag the chat onto a different provider.
      await client.setModel({
        ...(sessionId ? { sessionId } : { chatId }),
        model: active,
        reasoning: next,
      });
      // The gateway writes its override asynchronously (it answers over the WebSocket); re-read it.
      setTimeout(() => {
        void client
          .models(sessionId)
          .then((c) => {
            setCatalog(c);
            setPickedLevel(null);
          })
          .catch(() => undefined);
      }, 1800);
    } catch (err) {
      setPickedLevel(previous);
      setError(describeError(err, null));
    } finally {
      setLevelBusy(null);
    }
  };

  return (
    <Modal visible={visible} animationType="slide" transparent onRequestClose={onClose}>
      <KeyboardAvoidingView
        style={styles.backdrop}
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
      >
        <View style={styles.sheet}>
          <View style={styles.head}>
            <View style={{ flex: 1 }}>
              <Text style={styles.title}>Model for this chat</Text>
              <Text style={styles.sub} numberOfLines={1}>
                {active
                  ? [active, activeProvider, reasoningLabel(level)].filter(Boolean).join(' · ')
                  : 'Loading…'}
              </Text>
            </View>
            <Pressable onPress={() => void load(true)} hitSlop={8} accessibilityLabel="Refresh models" testID="model-refresh">
              <RefreshCw size={18} color={loading ? colors.accent : colors.muted} />
            </Pressable>
            <Pressable onPress={onClose} hitSlop={8} accessibilityLabel="Close" testID="model-close">
              <X size={20} color={colors.muted} />
            </Pressable>
          </View>

          <TextInput
            style={styles.search}
            value={query}
            onChangeText={setQuery}
            placeholder="Search models or providers"
            placeholderTextColor={colors.muted}
            autoCapitalize="none"
            autoCorrect={false}
            testID="model-search"
          />

          {error ? <Text style={styles.error}>{error}</Text> : null}

          {supportsReasoning && active ? (
            <View style={styles.segments} testID="model-reasoning">
              {REASONING_CHOICES.map((choice) => {
                const on = level != null && choiceForLevel(level) === choice.key;
                return (
                  <Pressable
                    key={choice.key}
                    style={[styles.segment, on && styles.segmentOn]}
                    onPress={() => void chooseLevel(choice.key)}
                    disabled={levelBusy != null || busy != null}
                    testID={`reasoning-${choice.key}`}
                    accessibilityLabel={`${choice.label} thinking depth`}
                  >
                    {levelBusy === choice.level ? (
                      <ActivityIndicator size="small" color={colors.accent} />
                    ) : (
                      <Text style={[styles.segmentText, on && styles.segmentTextOn]}>{choice.label}</Text>
                    )}
                  </Pressable>
                );
              })}
            </View>
          ) : null}

          {loading && !catalog ? (
            <View style={styles.center}>
              <ActivityIndicator color={colors.accent} />
            </View>
          ) : (
            <FlatList
              data={rows}
              keyExtractor={(r) => `${r.provider.slug}/${r.model}`}
              keyboardShouldPersistTaps="handled"
              initialNumToRender={24}
              windowSize={9}
              ListEmptyComponent={
                <Text style={styles.empty}>
                  {catalog?.providers.length
                    ? 'No model matches that search.'
                    : 'No configured models on the PC yet — add a provider in Hermes settings.'}
                </Text>
              }
              renderItem={({ item }) => {
                const isActive = item.model === active;
                const key = `${item.provider.slug}/${item.model}`;
                return (
                  <Pressable
                    style={({ pressed }) => [styles.row, pressed && { backgroundColor: colors.surfaceMuted }]}
                    onPress={() => void pick(item)}
                    disabled={busy != null}
                    testID={`model-${key}`}
                  >
                    <View style={{ flex: 1 }}>
                      <Text style={styles.model} numberOfLines={1}>
                        {item.model}
                      </Text>
                      <Text style={styles.provider} numberOfLines={1}>
                        {item.provider.name}
                        {item.vision ? ' · vision' : ''}
                        {item.reasoning ? ' · reasoning' : ''}
                      </Text>
                    </View>
                    {busy === key ? (
                      <ActivityIndicator size="small" color={colors.accent} />
                    ) : isActive ? (
                      <Check size={18} color={colors.accent} />
                    ) : null}
                  </Pressable>
                );
              }}
            />
          )}

          <Text style={styles.footnote}>
            Applies to this chat only; the PC keeps its own default. Set the global model on the PC.
          </Text>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const makeStyles = (colors: Palette) => StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.32)', justifyContent: 'flex-end' },
  sheet: {
    maxHeight: '86%',
    backgroundColor: colors.surface,
    borderTopLeftRadius: radii.lg,
    borderTopRightRadius: radii.lg,
    padding: spacing.md,
    gap: spacing.xs,
  },
  head: { flexDirection: 'row', alignItems: 'center', gap: spacing.md },
  title: { fontSize: type.sub, fontWeight: weight.semibold, color: colors.text },
  sub: { fontSize: type.meta, color: colors.muted },
  search: {
    backgroundColor: colors.surfaceMuted,
    borderRadius: radii.sm,
    paddingHorizontal: spacing.sm,
    paddingVertical: 8,
    fontSize: type.body,
    color: colors.text,
  },
  segments: {
    flexDirection: 'row',
    gap: 2,
    backgroundColor: colors.surfaceMuted,
    borderRadius: radii.sm,
    padding: 2,
  },
  segment: { flex: 1, alignItems: 'center', justifyContent: 'center', paddingVertical: 6, borderRadius: radii.sm - 2 },
  segmentOn: { backgroundColor: colors.accentSoft },
  segmentText: { fontSize: type.meta, color: colors.muted },
  segmentTextOn: { color: colors.accent, fontWeight: weight.semibold },
  center: { paddingVertical: spacing.xl, alignItems: 'center' },
  empty: { padding: spacing.lg, color: colors.muted, fontSize: type.body, textAlign: 'center' },
  error: { color: colors.dangerText, fontSize: type.meta },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingVertical: 9,
    paddingHorizontal: spacing.xxs,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.border,
  },
  model: { fontSize: type.body, color: colors.text },
  provider: { fontSize: 12, color: colors.muted },
  footnote: { fontSize: 11, color: colors.muted, paddingTop: spacing.xxs },
});
