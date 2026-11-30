import React, { useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { Brain, X } from 'lucide-react-native';
import type { BridgeClient } from '../bridge/client';
import { describeError } from '../bridge/errors';
import type { MemoryNote } from '../bridge/types';
import { noteIdOf, toNoteView } from '../memory/graph';
import { Markdown } from './Markdown';
import { radii, spacing, type, weight, usePalette, useThemedStyles, type Palette } from '../theme';

/**
 * One vault note, opened from a tap on the memory graph (`GET /v1/memory/note`): title and meta, the essence,
 * the entities / claims / links the note holds, then its text. Read-only, like the rest of «Память».
 */
export function MemoryNoteSheet({
  noteId,
  client,
  pcName,
  onClose,
}: {
  /** The id the graph reported (`note:<id>`); null keeps the sheet closed. */
  noteId: string | null;
  client: BridgeClient;
  pcName?: string | null;
  onClose: () => void;
}) {
  const styles = useThemedStyles(makeStyles);
  const colors = usePalette();
  const [note, setNote] = useState<MemoryNote | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    setNote(null);
    setError(null);
    if (!noteId) return;
    const ctrl = new AbortController();
    client.memoryNote(noteIdOf(noteId), ctrl.signal).then(
      (n) => {
        if (!ctrl.signal.aborted) setNote(n);
      },
      (err) => {
        if (ctrl.signal.aborted) return;
        const code = (err as { code?: string } | null)?.code;
        setError(
          code === 'MEMORY_NOTE_NOT_FOUND'
            ? 'Этой заметки больше нет в памяти ПК (её могли переместить или забыть).'
            : describeError(err, pcName),
        );
      },
    );
    return () => ctrl.abort();
  }, [noteId, client, pcName, tick]);

  const view = useMemo(() => (note ? toNoteView(note) : null), [note]);

  if (!noteId) return null;
  return (
    <Modal visible animationType="slide" transparent onRequestClose={onClose}>
      <View style={styles.backdrop}>
        <View style={styles.sheet} testID="memory-note-sheet">
          <View style={styles.head}>
            <Brain size={16} color={colors.muted} />
            <View style={{ flex: 1 }}>
              <Text style={styles.title} numberOfLines={2}>
                {view?.title ?? 'Заметка'}
              </Text>
              {view?.meta ? (
                <Text style={styles.meta} numberOfLines={2}>
                  {view.meta}
                </Text>
              ) : null}
            </View>
            <Pressable onPress={onClose} hitSlop={8} accessibilityLabel="Закрыть заметку" testID="memory-note-close">
              <X size={20} color={colors.muted} />
            </Pressable>
          </View>
          {error ? (
            <View style={styles.center}>
              <Text style={styles.error}>{error}</Text>
              <Pressable onPress={() => setTick((n) => n + 1)} hitSlop={8}>
                <Text style={styles.retry}>Повторить</Text>
              </Pressable>
            </View>
          ) : !view ? (
            <View style={styles.center}>
              <ActivityIndicator color={colors.accent} />
            </View>
          ) : (
            <ScrollView contentContainerStyle={styles.scroll}>
              {view.essence ? <Text style={styles.essence}>{view.essence}</Text> : null}
              {view.sections.map((section) => (
                <View key={section.title} style={styles.section}>
                  <Text style={styles.sectionTitle}>{section.title}</Text>
                  {section.lines.map((line, i) => (
                    <Text key={i} style={styles.line} selectable>
                      {line}
                    </Text>
                  ))}
                </View>
              ))}
              {view.body ? (
                <View style={styles.section}>
                  <Text style={styles.sectionTitle}>Текст заметки</Text>
                  <Markdown source={view.body} />
                  {view.bodyTruncated ? <Text style={styles.cut}>Заметка длиннее, показано начало.</Text> : null}
                </View>
              ) : null}
            </ScrollView>
          )}
        </View>
      </View>
    </Modal>
  );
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
  title: { fontSize: type.body, fontWeight: weight.semibold, color: colors.text },
  meta: { fontSize: 12, color: colors.muted },
  scroll: { paddingVertical: spacing.xs, gap: spacing.sm },
  essence: { fontSize: type.body, lineHeight: 22, color: colors.text },
  section: { gap: 4 },
  sectionTitle: { fontSize: type.section, fontWeight: weight.semibold, color: colors.muted },
  line: { fontSize: type.meta, lineHeight: 18, color: colors.text },
  cut: { fontSize: 12, color: colors.muted },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', paddingHorizontal: spacing.md, gap: spacing.xs },
  error: { fontSize: type.meta, color: colors.dangerText, textAlign: 'center', lineHeight: 18 },
  retry: { fontSize: type.meta, color: colors.accent, fontWeight: weight.semibold },
});
