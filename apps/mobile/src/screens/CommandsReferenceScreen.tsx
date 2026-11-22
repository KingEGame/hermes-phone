/**
 * «Команды» — the slash-command reference (`GET /v1/commands`, the gateway's own registry).
 *
 * The same list the desktop's `/` popover offers, grouped by the registry's categories and searchable
 * by name, alias or description. A tap copies `/name ` to the clipboard — it never sends anything, and
 * the argument template stays a hint in the row instead of being substituted.
 *
 * The registry belongs to the PC: this screen keeps only the last answer of the session in memory
 * (`commands/cache.ts`), so opening it with the PC unreachable still shows the list and says so.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Pressable,
  RefreshControl,
  SectionList,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import * as Clipboard from 'expo-clipboard';
import { Search, X } from 'lucide-react-native';
import { useBridge } from '../bridge/BridgeProvider';
import { describeError } from '../bridge/errors';
import type { SlashCommand } from '../bridge/types';
import { CommandRow, CommandSectionHeader } from '../components/CommandList';
import { cachedCommands, rememberCommands } from '../commands/cache';
import { countLabel, filterCommands, searchCommands } from '../commands/reference';
import type { ScreenProps } from '../navigation/types';
import { radii, spacing, type, weight, usePalette, useThemedStyles, type Palette } from '../theme';

/** How long the «Скопировано» pill stays up. */
const TOAST_MS = 2500;

/** HH:MM of when the cached answer arrived. */
function clock(at: number): string {
  const d = new Date(at);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function CommandsReferenceScreen(_props: ScreenProps<'Commands'>) {
  const styles = useThemedStyles(makeStyles);
  const colors = usePalette();
  const bridge = useBridge();
  const session = useMemo(() => cachedCommands(), []);
  const [commands, setCommands] = useState<SlashCommand[]>(session?.items ?? []);
  const [loading, setLoading] = useState(!session);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Set while the shown list is the session cache because the PC did not answer. */
  const [cachedAt, setCachedAt] = useState<number | null>(null);
  const [query, setQuery] = useState('');
  const [toast, setToast] = useState<string | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const load = useCallback(
    async (refresh = false, quiet = false) => {
      if (!quiet) setLoading(true);
      try {
        const res = await bridge.client.commands(refresh);
        const items = res.items ?? [];
        rememberCommands(items);
        setCommands(items);
        setCachedAt(null);
        setError(null);
      } catch (err) {
        const cached = cachedCommands();
        if (cached) {
          setCommands(cached.items);
          setCachedAt(cached.at);
        }
        setError(describeError(err, bridge.pairing.pcName));
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [bridge.client, bridge.pairing.pcName],
  );

  useEffect(() => {
    void load(false, !!session);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [load]);

  useEffect(
    () => () => {
      if (toastTimer.current) clearTimeout(toastTimer.current);
    },
    [],
  );

  const groups = useMemo(() => searchCommands(commands, query), [commands, query]);
  const shown = useMemo(() => filterCommands(commands, query).length, [commands, query]);
  const sections = useMemo(() => groups.map((g) => ({ title: g.category, data: g.commands })), [groups]);

  const flash = useCallback((text: string) => {
    setToast(text);
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(null), TOAST_MS);
  }, []);

  /** Tap → clipboard only. The toast repeats what was copied, so nothing lands as a surprise. */
  const copy = useCallback(
    async (text: string, command: SlashCommand, sub?: string) => {
      try {
        await Clipboard.setStringAsync(text);
        flash(`Скопировано: ${text.trim()} — вставьте в чат`);
      } catch (err) {
        flash(`Не удалось скопировать: ${describeError(err)}`);
      }
    },
    [flash],
  );

  const q = query.trim();
  const stale = !!cachedAt;
  const countLine = loading && !commands.length
    ? 'Спрашиваю реестр на ПК…'
    : `${countLabel(commands.length, shown)} ${q ? 'по запросу' : 'команд на ПК'} · тап — копировать`;

  return (
    <SafeAreaView style={styles.root} edges={['bottom']}>
      <View style={styles.head}>
        <View style={styles.search}>
          <Search size={15} color={colors.muted} />
          <TextInput
            value={query}
            onChangeText={setQuery}
            placeholder="Поиск: имя, алиас или описание"
            placeholderTextColor={colors.muted}
            style={styles.input}
            autoCapitalize="none"
            autoCorrect={false}
            returnKeyType="search"
            testID="commands-search"
          />
          {query ? (
            <Pressable onPress={() => setQuery('')} hitSlop={10} testID="commands-search-clear">
              <X size={15} color={colors.muted} />
            </Pressable>
          ) : null}
        </View>
        <Text style={styles.lead} testID="commands-count">
          {countLine}
        </Text>
      </View>

      <SectionList
        sections={sections}
        keyExtractor={(item) => item.name}
        stickySectionHeadersEnabled={false}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={styles.body}
        renderSectionHeader={({ section }) => (
          <CommandSectionHeader title={section.title} count={section.data.length} />
        )}
        renderItem={({ item, index, section }) => (
          <CommandRow
            command={item}
            first={index === 0}
            last={index === section.data.length - 1}
            onCopy={copy}
          />
        )}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => {
              setRefreshing(true);
              void load(true, true);
            }}
            tintColor={colors.accent}
          />
        }
        ListHeaderComponent={
          error ? (
            <View style={styles.banner} testID={stale ? 'commands-offline' : 'commands-error'}>
              <Text style={styles.bannerText}>
                {stale
                  ? `ПК недоступен — список из кэша (сохранён в ${clock(cachedAt!)}). ${error}`
                  : error}
              </Text>
              <Pressable onPress={() => void load()} hitSlop={8}>
                <Text style={styles.retry}>Try again</Text>
              </Pressable>
            </View>
          ) : null
        }
        ListEmptyComponent={
          loading ? (
            <View style={styles.center}>
              <ActivityIndicator color={colors.accent} />
            </View>
          ) : (
            <Text style={styles.empty} testID="commands-empty">
              {error && !commands.length
                ? 'Реестр не загрузился: ПК не ответил, а кэша этой сессии ещё нет. Причина — в сообщении выше.'
                : commands.length
                  ? `Ничего не нашлось по «${q}».`
                  : 'ПК вернул пустой реестр команд — это нормально, если на нём нет доступных слэш-команд, но проверьте, что шлюз запущен и соединение с ПК есть.'}
            </Text>
          )
        }
        ListFooterComponent={
          commands.length ? (
            <Text style={styles.foot}>
              Список — реестр шлюза на ПК: те же команды, что в палитре `/` на десктопе. Здесь ничего не
              выполняется, тап только копирует строку. Потяните вниз, чтобы попросить ПК перечитать
              реестр.
            </Text>
          ) : null
        }
      />

      {toast ? (
        <View style={styles.toast} pointerEvents="none" testID="commands-toast">
          <Text style={styles.toastText}>{toast}</Text>
        </View>
      ) : null}
    </SafeAreaView>
  );
}

const makeStyles = (colors: Palette) => StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.bg },
  head: {
    paddingHorizontal: spacing.md,
    paddingTop: spacing.sm,
    paddingBottom: spacing.xs,
    gap: 6,
    backgroundColor: colors.bg,
  },
  search: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    backgroundColor: colors.surface,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    borderRadius: radii.md,
    paddingHorizontal: spacing.sm,
    paddingVertical: 8,
  },
  input: { flex: 1, fontSize: type.body, color: colors.text, padding: 0 },
  lead: { fontSize: type.meta, color: colors.muted },
  body: { paddingHorizontal: spacing.md, paddingBottom: spacing.xl },
  banner: {
    backgroundColor: colors.warnSoft,
    borderRadius: radii.sm,
    padding: spacing.sm,
    gap: 4,
    marginTop: spacing.sm,
  },
  bannerText: { fontSize: type.meta, color: colors.warnText },
  retry: { fontSize: type.meta, fontWeight: weight.semibold, color: colors.accent },
  center: { paddingVertical: spacing.xl, alignItems: 'center' },
  empty: { fontSize: type.body, color: colors.muted, paddingVertical: spacing.lg, textAlign: 'center' },
  foot: { fontSize: 12, lineHeight: 17, color: colors.muted, paddingTop: spacing.md },
  toast: {
    position: 'absolute',
    left: spacing.md,
    right: spacing.md,
    bottom: spacing.md,
    backgroundColor: colors.text,
    borderRadius: radii.sm,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs,
  },
  toastText: { fontSize: type.meta, color: colors.onDark, textAlign: 'center' },
});
