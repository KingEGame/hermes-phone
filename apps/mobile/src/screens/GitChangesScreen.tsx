/**
 * «Изменения» — what is uncommitted in a project folder on the PC (`GET /v1/git/status` and
 * `GET /v1/git/diff`), read-only.
 *
 * The list is the PC's own `git status`: one row per file with its letter (M/A/D/R), the branch
 * and head above it. Tapping a file opens its unified diff with `+`/`-` highlighting; the header
 * button opens the whole folder's diff. Nothing on this screen writes, stages or commits — the PC
 * only ever runs `git status` / `git diff` for it.
 */
import React, { useCallback, useState } from 'react';
import { ActivityIndicator, FlatList, Pressable, RefreshControl, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useFocusEffect } from '@react-navigation/native';
import { useLayoutEffect } from 'react';
import { GitBranch, RefreshCw } from 'lucide-react-native';
import { useBridge } from '../bridge/BridgeProvider';
import { useProjectContext } from '../bridge/useProjectContext';
import { describeError } from '../bridge/errors';
import type { GitFileChange, GitStatus } from '../bridge/types';
import { branchLine, changeHint, changesSummary, statusTone, type ChangeTone } from '../git/changes';
import { GitDiffSheet } from '../components/GitDiffSheet';
import type { ScreenProps } from '../navigation/types';
import { radii, spacing, type, weight, usePalette, useThemedStyles, type Palette } from '../theme';

const toneMap = (colors: Palette): Record<ChangeTone, { bg: string; fg: string }> => ({
  added: { bg: colors.successSoft, fg: colors.successText },
  deleted: { bg: colors.dangerSoft, fg: colors.dangerText },
  modified: { bg: colors.warnSoft, fg: colors.warnText },
  renamed: { bg: colors.accentSoft, fg: colors.accent },
  conflict: { bg: colors.dangerSoft, fg: colors.dangerText },
});

export function GitChangesScreen({ navigation, route }: ScreenProps<'GitChanges'>) {
  const styles = useThemedStyles(makeStyles);
  const colors = usePalette();
  const { slug } = route.params;
  const name = route.params.name ?? slug;
  const bridge = useBridge();
  // Same project context as ProjectScreen: «Изменения» is still the same folder.
  useProjectContext(slug, name);
  const [status, setStatus] = useState<GitStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  /** The file whose diff is open; `''` = the whole folder's diff, null = closed. */
  const [diffPath, setDiffPath] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setStatus(await bridge.client.gitStatus(slug));
      setError(null);
    } catch (err) {
      setError(describeError(err, bridge.pairing.pcName));
    }
  }, [bridge.client, bridge.pairing.pcName, slug]);

  useLayoutEffect(() => {
    navigation.setOptions({
      title: name,
      headerRight: () => (
        <Pressable
          onPress={() => void load()}
          hitSlop={10}
          accessibilityLabel="Reload changes"
          testID="git-reload"
          style={{ paddingHorizontal: spacing.xs }}
        >
          <RefreshCw size={18} color={colors.muted} />
        </Pressable>
      ),
    });
  }, [navigation, name, load]);

  useFocusEffect(
    useCallback(() => {
      void load();
    }, [load]),
  );

  const files = status?.files ?? [];

  const renderFile = ({ item }: { item: GitFileChange }) => {
    const tone = toneMap(colors)[statusTone(item.status)];
    const hint = changeHint(item);
    return (
      <Pressable
        onPress={() => setDiffPath(item.path)}
        style={styles.row}
        testID={`git-file-${item.path}`}
        accessibilityLabel={`Show diff of ${item.path}`}
      >
        <View style={[styles.chip, { backgroundColor: tone.bg }]}>
          <Text style={[styles.chipText, { color: tone.fg }]}>{item.status}</Text>
        </View>
        <View style={{ flex: 1 }}>
          <Text style={styles.filePath} numberOfLines={2}>
            {item.path}
          </Text>
          {hint ? (
            <Text style={styles.hint} numberOfLines={1}>
              {hint}
            </Text>
          ) : null}
        </View>
      </Pressable>
    );
  };

  return (
    <SafeAreaView style={styles.root} edges={['bottom']}>
      {error ? (
        <View style={styles.banner}>
          <Text style={styles.bannerText}>{error}</Text>
        </View>
      ) : null}

      {status ? (
        <Pressable onPress={() => setDiffPath('')} style={styles.head} testID="git-whole-diff">
          <GitBranch size={16} color={colors.accent} />
          <View style={{ flex: 1 }}>
            <Text style={styles.branch} numberOfLines={1}>
              {branchLine(status)}
            </Text>
            <Text style={styles.summary} numberOfLines={1}>
              {status.repo ? changesSummary(status) : 'This project folder is not a git repository.'}
            </Text>
          </View>
          {status.repo && !status.clean ? <Text style={styles.showAll}>Show all</Text> : null}
        </Pressable>
      ) : null}

      <FlatList
        data={files}
        keyExtractor={(f) => f.path}
        renderItem={renderFile}
        ItemSeparatorComponent={() => <View style={styles.sep} />}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={async () => {
              setRefreshing(true);
              await load();
              setRefreshing(false);
            }}
          />
        }
        ListFooterComponent={
          status?.truncated ? (
            <Text style={styles.footer}>Showing the first 500 files — the rest is on the PC.</Text>
          ) : null
        }
        ListEmptyComponent={
          <View style={styles.empty}>
            {status === null && !error ? (
              <ActivityIndicator color={colors.accent} />
            ) : status && !status.repo ? (
              <>
                <Text style={styles.emptyTitle}>Not a git repository</Text>
                <Text style={styles.emptyHint}>
                  The phone shows uncommitted changes of a project that is a git checkout on the PC.
                  This folder is not one.
                </Text>
              </>
            ) : (
              <>
                <Text style={styles.emptyTitle}>Nothing uncommitted.</Text>
                <Text style={styles.emptyHint}>
                  The working tree matches the last commit. Changes made in a chat on the PC show up
                  here when you come back.
                </Text>
              </>
            )}
          </View>
        }
        contentContainerStyle={{ paddingBottom: spacing.xxl }}
        testID="git-file-list"
      />

      <GitDiffSheet
        visible={diffPath !== null}
        project={slug}
        path={diffPath || null}
        title={name}
        client={bridge.client}
        onClose={() => setDiffPath(null)}
      />
    </SafeAreaView>
  );
}

const makeStyles = (colors: Palette) => StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.bg },
  banner: { backgroundColor: colors.warnSoft, padding: spacing.sm, paddingHorizontal: spacing.md },
  bannerText: { color: colors.warnText, fontSize: type.meta, lineHeight: 18 },
  head: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    backgroundColor: colors.surface,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.border,
  },
  branch: { fontSize: type.meta, fontWeight: weight.semibold, color: colors.text },
  summary: { fontSize: 12, color: colors.muted },
  showAll: { fontSize: type.meta, color: colors.accent, fontWeight: weight.semibold },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    backgroundColor: colors.surface,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    minHeight: 52,
  },
  chip: { width: 26, height: 26, borderRadius: radii.sm, alignItems: 'center', justifyContent: 'center' },
  chipText: { fontSize: 13, fontWeight: weight.semibold, fontFamily: 'monospace' },
  filePath: { fontSize: type.body, color: colors.text, fontFamily: 'monospace' },
  hint: { fontSize: 12, color: colors.muted },
  sep: { height: StyleSheet.hairlineWidth, backgroundColor: colors.border },
  footer: { padding: spacing.md, fontSize: 12, color: colors.muted, textAlign: 'center' },
  empty: { padding: spacing.xl, alignItems: 'center', gap: spacing.xs },
  emptyTitle: { color: colors.text, fontSize: type.body, textAlign: 'center', fontWeight: weight.semibold },
  emptyHint: { color: colors.muted, fontSize: type.meta, textAlign: 'center', lineHeight: 18 },
});
