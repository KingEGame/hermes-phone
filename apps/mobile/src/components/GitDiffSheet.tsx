/**
 * One unified diff from the PC, coloured: `+` lines green, `-` lines red, hunk headers on the
 * accent, file headers muted. The PC does the work (`git diff -U3`, capped at 200 KB); this sheet
 * only renders what came back. `path = null` means the whole project folder. Read-only by design.
 */
import React, { useEffect, useState } from 'react';
import { ActivityIndicator, Modal, Platform, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { GitBranch, RefreshCw, X } from 'lucide-react-native';
import type { BridgeClient } from '../bridge/client';
import { describeError } from '../bridge/errors';
import { fileName } from '../bridge/artifacts';
import type { GitDiff } from '../bridge/types';
import { diffLines, statSummary, type DiffLine } from '../git/changes';
import { radii, spacing, type, weight, usePalette, useThemedStyles, type Palette } from '../theme';

export function GitDiffSheet({
  visible,
  project,
  path,
  title,
  client,
  onClose,
}: {
  visible: boolean;
  /** Project slug on the PC. */
  project: string;
  /** File inside the project folder, or null for every uncommitted change. */
  path: string | null;
  /** What the header calls this diff (the project name, usually). */
  title?: string;
  client: BridgeClient;
  onClose: () => void;
}) {
  const styles = useThemedStyles(makeStyles);
  const colors = usePalette();
  const [diff, setDiff] = useState<GitDiff | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    if (!visible) return;
    let alive = true;
    setLoading(true);
    setDiff(null);
    setError(null);
    client.gitDiff(project, path ?? undefined).then(
      (body) => {
        if (!alive) return;
        setDiff(body);
        setLoading(false);
      },
      (err) => {
        if (!alive) return;
        setError(describeError(err));
        setLoading(false);
      },
    );
    return () => {
      alive = false;
    };
  }, [visible, project, path, client, tick]);

  if (!visible) return null;
  const rows = diff ? diffLines(diff.diff) : [];
  const heading = path ? fileName(path) : (title ?? 'Changes');

  return (
    <Modal visible animationType="slide" transparent onRequestClose={onClose}>
      <View style={styles.backdrop}>
        <View style={styles.sheet}>
          <View style={styles.head}>
            <GitBranch size={14} color={colors.muted} />
            <View style={{ flex: 1 }}>
              <Text style={styles.name} numberOfLines={1}>
                {heading}
              </Text>
              <Text style={styles.path} numberOfLines={1}>
                {diff ? [path ?? 'all uncommitted changes', statSummary(diff)].filter(Boolean).join(' · ') : project}
              </Text>
            </View>
            <Pressable onPress={() => setTick((n) => n + 1)} hitSlop={8} accessibilityLabel="Reload diff" testID="git-diff-reload">
              <RefreshCw size={16} color={colors.muted} />
            </Pressable>
            <Pressable onPress={onClose} hitSlop={8} accessibilityLabel="Close diff" testID="git-diff-close">
              <X size={20} color={colors.muted} />
            </Pressable>
          </View>
          {error ? (
            <Text style={styles.error}>{error}</Text>
          ) : loading ? (
            <View style={styles.center}>
              <ActivityIndicator color={colors.accent} />
            </View>
          ) : rows.length === 0 ? (
            <View style={styles.center}>
              <Text style={styles.emptyTitle}>No uncommitted changes.</Text>
              <Text style={styles.emptyHint}>
                {path ? 'This file is identical to the last commit.' : 'The working tree matches the last commit.'}
              </Text>
            </View>
          ) : (
            <ScrollView contentContainerStyle={styles.scroll} testID="git-diff-lines">
              {diff?.truncated ? (
                <Text style={styles.truncated}>
                  Only the first 200 KB are shown — the whole diff is on the PC.
                </Text>
              ) : null}
              {rows.map((line, i) => (
                <Text key={i} style={[styles.line, lineStyle(line, colors)]} selectable>
                  {line.text || ' '}
                </Text>
              ))}
            </ScrollView>
          )}
        </View>
      </View>
    </Modal>
  );
}

const lineColors = (colors: Palette): Record<DiffLine['kind'], { backgroundColor: string; color: string }> => ({
  add: { backgroundColor: colors.successSoft, color: colors.successText },
  del: { backgroundColor: colors.dangerSoft, color: colors.dangerText },
  hunk: { backgroundColor: colors.accentSoft, color: colors.accent },
  meta: { backgroundColor: 'transparent', color: colors.muted },
  context: { backgroundColor: 'transparent', color: colors.text },
});

function lineStyle(line: DiffLine, colors: Palette) {
  return lineColors(colors)[line.kind];
}

const makeStyles = (colors: Palette) => StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.32)', justifyContent: 'flex-end' },
  sheet: {
    height: '86%',
    backgroundColor: colors.surface,
    borderTopLeftRadius: radii.lg,
    borderTopRightRadius: radii.lg,
    padding: spacing.md,
    gap: spacing.xs,
  },
  head: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
  name: { fontSize: type.body, fontWeight: weight.semibold, color: colors.text },
  path: { fontSize: 11, color: colors.muted },
  scroll: { paddingVertical: spacing.xs },
  line: {
    fontFamily: Platform.select({ ios: 'Menlo', default: 'monospace' }),
    fontSize: 12,
    lineHeight: 17,
  },
  truncated: { fontSize: type.meta, color: colors.warnText, backgroundColor: colors.warnSoft, padding: spacing.xs, borderRadius: radii.sm },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: spacing.xs, padding: spacing.lg },
  emptyTitle: { fontSize: type.body, fontWeight: weight.semibold, color: colors.text, textAlign: 'center' },
  emptyHint: { fontSize: type.meta, color: colors.muted, textAlign: 'center', lineHeight: 18 },
  error: { fontSize: type.meta, color: colors.dangerText, paddingVertical: spacing.sm },
});
