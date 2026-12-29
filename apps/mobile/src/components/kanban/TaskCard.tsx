/**
 * One card, as the desktop board draws it (`board.tsx` Card + CardFooter):
 *
 *   ┃ title (2 lines)
 *   ┃ summary — newest worker summary, else the body (2 lines)
 *   ┃ [avatar] работает · 34s | нет heartbeat | block_kind | не запустится     ↑50  ☑2/5  💬3  🔗2  ⚠1  485dee
 *
 * The left rule is the column's tone; a running card also carries the travelling arc on its border.
 * A tap opens the card; a long-press shows the desktop's hover tooltips (what the arc / the chip /
 * the block kind mean) because a phone has no hover. What each element shows is decided in
 * `kanban/board.ts` (`footerModel`), this file only paints it.
 */
import React, { useState } from 'react';
import { Alert, Pressable, StyleSheet, Text, View, type LayoutChangeEvent } from 'react-native';
import { ArrowUp, CircleAlert, Link2, ListChecks, MessageSquare, TriangleAlert, Unplug } from 'lucide-react-native';
import type { KanbanTask } from '../../bridge/types';
import { runClockLabel } from '../../kanban/arc';
import { cardHints, cardSummary, footerModel } from '../../kanban/board';
import { ru } from '../../kanban/i18n';
import { radii, spacing, usePalette, useThemedStyles, type Palette } from '../../theme';
import { Avatar } from './Avatar';
import { RunArc } from './RunArc';

/** The desktop's amber-500 — «raised priority», «won't run» and the stale arc. */
const AMBER = '#f59e0b';

const CARD_RADIUS = radii.sm;

interface Props {
  task: KanbanTask;
  /** Column tone — the left rule and the arc. */
  tone: string;
  /** The PC's clock, epoch seconds: the run clock and the stale test both read it. */
  nowSec: number;
  onOpen: (task: KanbanTask) => void;
}

export function TaskCard({ task, tone, nowSec, onOpen }: Props) {
  const styles = useThemedStyles(makeStyles);
  const colors = usePalette();
  const [size, setSize] = useState<{ w: number; h: number } | null>(null);

  const footer = footerModel(task, { nowSec });
  const summary = cardSummary(task);
  const clock = footer.clock ? runClockLabel(task, nowSec, ru.working) : null;
  const animated = footer.arc === 'running' || footer.arc === 'stale';

  const onLayout = (e: LayoutChangeEvent) => {
    const { width, height } = e.nativeEvent.layout;
    setSize((prev) =>
      prev && Math.abs(prev.w - width) < 0.5 && Math.abs(prev.h - height) < 0.5 ? prev : { w: width, h: height },
    );
  };

  const hints = cardHints(task, footer, ru);
  const showHints = () => Alert.alert(task.title || task.id, hints.join('\n\n'));

  return (
    <Pressable
      onPress={() => onOpen(task)}
      onLongPress={hints.length ? showHints : undefined}
      onLayout={onLayout}
      style={({ pressed }) => [styles.card, { borderLeftColor: tone }, pressed && styles.cardPressed]}
      testID={`kanban-task-${task.id}`}
    >
      {animated && size ? (
        <RunArc width={size.w} height={size.h} radius={CARD_RADIUS} tone={tone} stale={footer.arc === 'stale'} />
      ) : null}

      <Text style={styles.title} numberOfLines={2}>
        {task.title || task.id}
      </Text>
      {summary ? (
        <Text style={styles.summary} numberOfLines={2}>
          {summary}
        </Text>
      ) : null}

      <View style={styles.footer}>
        {footer.attached ? (
          <View style={styles.chip}>
            <Avatar name={footer.attached} size={18} />
            <Text style={[styles.chipText, { color: tone }]} numberOfLines={1}>
              {footer.attachedInferred ? '→ ' : ''}
              {footer.attached}
            </Text>
          </View>
        ) : footer.avatar ? (
          <Avatar name={footer.avatar} size={18} />
        ) : null}

        {clock ? (
          <Text style={[styles.clock, { color: tone }]} testID={`kanban-clock-${task.id}`}>
            {clock}
          </Text>
        ) : null}
        {footer.noHeartbeat ? <Text style={[styles.clock, { color: AMBER }]}>{ru.noHeartbeat}</Text> : null}
        {footer.blockKind ? (
          <View style={styles.inline}>
            <CircleAlert size={12} color={colors.danger} />
            <Text style={[styles.flag, { color: colors.danger }]}>{footer.blockKind}</Text>
          </View>
        ) : null}
        {footer.wontRun ? (
          <View style={styles.inline}>
            <Unplug size={12} color={AMBER} />
            <Text style={[styles.flag, { color: AMBER }]}>{ru.wontRun}</Text>
          </View>
        ) : null}

        <View style={styles.right}>
          {footer.priority ? (
            <View style={styles.inline} testID={`kanban-priority-${task.id}`}>
              <ArrowUp size={12} color={AMBER} />
              <Text style={[styles.flag, { color: AMBER }]}>{footer.priority}</Text>
            </View>
          ) : null}
          {footer.progress ? (
            <View style={styles.inline}>
              <ListChecks size={12} color={colors.muted} />
              <Text style={styles.meta}>
                {footer.progress.done}/{footer.progress.total}
              </Text>
            </View>
          ) : null}
          {footer.comments ? (
            <View style={styles.inline}>
              <MessageSquare size={12} color={colors.muted} />
              <Text style={styles.meta}>{footer.comments}</Text>
            </View>
          ) : null}
          {footer.links ? (
            <View style={styles.inline}>
              <Link2 size={12} color={colors.muted} />
              <Text style={styles.meta}>{footer.links}</Text>
            </View>
          ) : null}
          {footer.warnings ? (
            <View style={styles.inline}>
              <TriangleAlert size={12} color={colors.danger} />
              <Text style={[styles.flag, { color: colors.danger }]}>{footer.warnings}</Text>
            </View>
          ) : null}
          {footer.created ? <Text style={styles.faint}>{footer.created}</Text> : null}
          <Text style={styles.id}>{footer.shortId}</Text>
        </View>
      </View>
    </Pressable>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    card: {
      backgroundColor: colors.surface,
      borderRadius: CARD_RADIUS,
      borderWidth: 1,
      borderColor: colors.border,
      borderLeftWidth: 2,
      padding: spacing.sm,
      gap: 8,
    },
    cardPressed: { backgroundColor: colors.surfaceMuted },
    title: { fontSize: 14, lineHeight: 19, color: colors.text, fontWeight: '600' },
    summary: { fontSize: 12, lineHeight: 16, color: colors.muted },
    footer: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', columnGap: 8, rowGap: 4 },
    chip: { flexDirection: 'row', alignItems: 'center', gap: 4, flexShrink: 1 },
    chipText: { fontSize: 11, fontWeight: '600', flexShrink: 1 },
    clock: { fontSize: 11, fontWeight: '600' },
    inline: { flexDirection: 'row', alignItems: 'center', gap: 2 },
    flag: { fontSize: 11, fontWeight: '500' },
    meta: { fontSize: 11, color: colors.muted },
    faint: { fontSize: 11, color: colors.borderStrong },
    id: { fontSize: 11, color: colors.borderStrong, fontFamily: 'monospace' },
    right: { marginLeft: 'auto', flexDirection: 'row', alignItems: 'center', columnGap: 8, flexShrink: 1 },
  });
