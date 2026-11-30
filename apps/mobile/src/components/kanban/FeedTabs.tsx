/**
 * The detail's feed (desktop `FeedTabs`): Comments / Activity / Runs / Worker log behind a segmented
 * control that hides itself when there is only the comment thread. Comments come with the composer;
 * the rest is read-only. All wording and ordering rules live in `kanban/detail.ts`.
 */
import React, { useMemo, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { Markdown } from '../Markdown';
import type { KanbanTaskDetail, KanbanLog } from '../../bridge/types';
import { activeTab, agoRu, durationLabel, eventLine, feedTabs, newestFirst, runFailed, type FeedTab } from '../../kanban/detail';
import { ru } from '../../kanban/i18n';
import { radii, spacing, type, weight, usePalette, useThemedStyles, type Palette } from '../../theme';
import { CommentComposer } from './CommentComposer';

interface Props {
  detail: KanbanTaskDetail;
  log: KanbanLog | null;
  nowSec: number;
  commentPending: boolean;
  onComment: (body: string, requeue: boolean) => Promise<boolean>;
  /** Reports the tab the user is on, so the screen can poll the log only while it is showing. */
  onTab?: (tab: FeedTab) => void;
}

export function FeedTabs({ detail, log, nowSec, commentPending, onComment, onTab }: Props) {
  const styles = useThemedStyles(makeStyles);
  const colors = usePalette();
  const [chosen, setChosen] = useState<FeedTab>('comments');
  const hasLog = Boolean(log?.exists && log.content);
  const tabs = useMemo(() => feedTabs(detail, hasLog), [detail, hasLog]);
  const tab = activeTab(chosen, tabs);
  const status = detail.task.status;

  const pick = (id: FeedTab) => {
    setChosen(id);
    onTab?.(id);
  };

  return (
    <View style={styles.wrap} testID="kanban-feed">
      {tabs.length > 1 ? (
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.tabs}>
          {tabs.map((t) => (
            <Pressable
              key={t.id}
              onPress={() => pick(t.id)}
              accessibilityRole="tab"
              accessibilityState={{ selected: t.id === tab }}
              style={[styles.tab, t.id === tab && styles.tabOn]}
              testID={`kanban-tab-${t.id}`}
            >
              <Text style={[styles.tabText, t.id === tab && styles.tabTextOn]}>{t.label}</Text>
            </Pressable>
          ))}
        </ScrollView>
      ) : (
        <Text style={styles.section}>{ru.comments(detail.comments.length)}</Text>
      )}

      {tab === 'comments' ? (
        <View style={styles.list}>
          {detail.comments.length === 0 ? <Text style={styles.muted}>{ru.noComments}</Text> : null}
          {detail.comments.map((comment) => (
            <View key={comment.id} style={styles.comment}>
              <View style={styles.commentHead}>
                <Text style={styles.author}>{comment.author || ru.someone}</Text>
                <Text style={styles.when}>{agoRu(comment.created_at_ts, nowSec) ?? ''}</Text>
              </View>
              <Markdown source={comment.body} />
            </View>
          ))}
          <CommentComposer status={status} pending={commentPending} onSubmit={onComment} />
        </View>
      ) : null}

      {tab === 'activity' ? (
        <View style={styles.list} testID="kanban-activity">
          {newestFirst(detail.events).map((event) => {
            const line = eventLine(event);
            return (
              <View key={event.id} style={styles.eventRow}>
                <View style={styles.eventText}>
                  <Text style={styles.eventLabel}>{line.label}</Text>
                  {line.detail ? (
                    <Text style={styles.eventDetail} numberOfLines={2}>
                      {line.detail}
                    </Text>
                  ) : null}
                </View>
                <Text style={styles.when}>{agoRu(event.created_at, nowSec) ?? ''}</Text>
              </View>
            );
          })}
        </View>
      ) : null}

      {tab === 'runs' ? (
        <View style={styles.list} testID="kanban-runs">
          {newestFirst(detail.runs).map((run) => {
            const failed = runFailed(run);
            const took = durationLabel(run.started_at, run.ended_at);
            const said = run.error ?? run.summary;
            return (
              <View key={run.id} style={styles.run}>
                <View style={styles.runHead}>
                  <View style={[styles.badge, { backgroundColor: failed ? colors.dangerSoft : colors.surfaceMuted }]}>
                    <Text style={[styles.badgeText, { color: failed ? colors.dangerText : colors.muted }]}>{run.outcome ?? run.status}</Text>
                  </View>
                  {run.profile ? <Text style={styles.runProfile}>{run.profile}</Text> : null}
                  {took ? <Text style={styles.when}>{took}</Text> : null}
                  <Text style={[styles.when, styles.right]}>{agoRu(run.ended_at ?? run.started_at, nowSec) ?? ''}</Text>
                </View>
                {said ? (
                  <Text style={[styles.runText, failed && { color: colors.dangerText }]} numberOfLines={4}>
                    {said}
                  </Text>
                ) : null}
              </View>
            );
          })}
        </View>
      ) : null}

      {tab === 'log' && log ? (
        <View style={styles.list} testID="kanban-log">
          {log.truncated ? <Text style={styles.muted}>{ru.logTruncated}</Text> : null}
          <ScrollView horizontal style={styles.logBox} contentContainerStyle={styles.logInner} nestedScrollEnabled>
            <Text style={styles.logText} selectable>
              {log.content}
            </Text>
          </ScrollView>
        </View>
      ) : null}
    </View>
  );
}

const MONO = 'monospace';

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    wrap: { gap: spacing.sm },
    tabs: { gap: spacing.xs },
    tab: { height: 32, paddingHorizontal: 12, borderRadius: radii.pill, backgroundColor: colors.surfaceMuted, justifyContent: 'center' },
    tabOn: { backgroundColor: colors.accentSoft },
    tabText: { fontSize: 12, color: colors.muted },
    tabTextOn: { color: colors.accent, fontWeight: weight.semibold },
    section: { fontSize: type.section, color: colors.muted, fontWeight: weight.semibold, textTransform: 'uppercase' },
    list: { gap: spacing.sm },
    muted: { fontSize: 12, color: colors.muted },
    comment: { gap: 2 },
    commentHead: { flexDirection: 'row', alignItems: 'baseline', gap: spacing.xs },
    author: { fontSize: type.meta, color: colors.text, fontWeight: weight.semibold },
    when: { fontSize: 11, color: colors.muted },
    right: { marginLeft: 'auto' },
    eventRow: { flexDirection: 'row', alignItems: 'flex-start', gap: spacing.xs },
    eventText: { flex: 1 },
    eventLabel: { fontSize: 12, color: colors.text },
    eventDetail: { fontSize: 11, color: colors.muted },
    run: { gap: 2 },
    runHead: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
    badge: { paddingHorizontal: 6, paddingVertical: 1, borderRadius: 4 },
    badgeText: { fontSize: 11, fontWeight: weight.semibold },
    runProfile: { fontSize: 12, color: colors.muted },
    runText: { fontSize: 12, color: colors.muted, lineHeight: 17 },
    logBox: { maxHeight: 280, backgroundColor: colors.surfaceMuted, borderRadius: radii.sm },
    logInner: { padding: spacing.xs },
    logText: { fontFamily: MONO, fontSize: 11, lineHeight: 15, color: colors.text },
  });
