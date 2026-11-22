/**
 * «Автоматизация» — the PC's scheduled jobs (`GET /v1/cron`).
 *
 * The list is a read-only projection of the gateway scheduler's own store; pause / resume / run
 * make the PC execute `hermes cron <action> <id>`, so the change is the scheduler's, not the
 * phone's. Every action is confirmed and its outcome (including a refusal in the CLI's own words)
 * is shown above the list.
 */
import React, { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, Alert, Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Play, Pause } from 'lucide-react-native';
import { useBridge } from '../bridge/BridgeProvider';
import { describeError } from '../bridge/errors';
import type { CronAction, CronJob } from '../bridge/types';
import {
  jobKindLabel,
  jobStatus,
  lastRunLabel,
  nextRunIn,
  repeatLabel,
  statusLabel,
  type CronStatus,
} from '../cron/format';
import type { ScreenProps } from '../navigation/types';
import { radii, spacing, type, weight, usePalette, useThemedStyles, type Palette } from '../theme';

const badgeMap = (colors: Palette): Record<CronStatus, { bg: string; fg: string }> => ({
  active: { bg: colors.successSoft, fg: colors.successText },
  paused: { bg: colors.warnSoft, fg: colors.warnText },
  failing: { bg: colors.dangerSoft, fg: colors.dangerText },
  finished: { bg: colors.surfaceMuted, fg: colors.muted },
});

const CTA: Record<CronAction, string> = { pause: 'Pause', resume: 'Resume', run: 'Run now' };

export function CronScreen({ navigation }: ScreenProps<'Cron'>) {
  const styles = useThemedStyles(makeStyles);
  const colors = usePalette();
  const bridge = useBridge();
  const [jobs, setJobs] = useState<CronJob[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Last outcome of a tap — success or the PC's refusal, shown above the list. */
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);
  /** `${id}:${action}` while the PC runs the CLI, so only that button spins. */
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(
    async (quiet = false) => {
      if (!quiet) setLoading(true);
      try {
        const res = await bridge.client.cron();
        setJobs(res.items);
        setError(null);
      } catch (err) {
        setError(describeError(err, bridge.pairing.pcName));
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [bridge.client, bridge.pairing.pcName],
  );

  useEffect(() => {
    void load();
  }, [load]);

  const act = async (job: CronJob, action: CronAction) => {
    setBusy(`${job.id}:${action}`);
    setNotice(null);
    try {
      const out = await bridge.client.cronAction(job.id, action);
      const said = oneLine(out.stdout_tail);
      setNotice({
        ok: out.ok,
        text: out.ok ? `${CTA[action]} “${job.name}” — ${said || 'accepted by the PC'}` : said || `the PC refused to ${action} this job`,
      });
      // Reload even on a refusal: the PC's state is the truth, the tap may simply be out of date.
      await load(true);
    } catch (err) {
      setError(describeError(err, bridge.pairing.pcName));
    } finally {
      setBusy(null);
    }
  };

  const confirm = (job: CronJob, action: CronAction) => {
    const [title, body] =
      action === 'pause'
        ? [`Pause “${job.name}”?`, 'The PC stops running it until you resume it. Nothing is deleted.']
        : action === 'resume'
          ? [`Resume “${job.name}”?`, 'The PC schedules it again from its own clock.']
          : [`Run “${job.name}” now?`, 'The PC runs it on the next scheduler tick. If it delivers messages, they go to its usual target.'];
    Alert.alert(title, body, [
      { text: 'Cancel', style: 'cancel' },
      { text: CTA[action], onPress: () => void act(job, action) },
    ]);
  };

  const now = Date.now();

  return (
    <SafeAreaView style={styles.root} edges={['bottom']}>
      <ScrollView
        contentContainerStyle={styles.body}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => {
              setRefreshing(true);
              void load(true);
            }}
            tintColor={colors.accent}
          />
        }
      >
        <Text style={styles.lead}>
          Jobs live on the PC and run on its clock. This screen asks that scheduler — nothing is edited on this phone.
        </Text>

        {error ? (
          <View style={styles.banner} testID="cron-error">
            <Text style={styles.bannerText}>{error}</Text>
            <Pressable onPress={() => void load()} hitSlop={8}>
              <Text style={styles.retry}>Try again</Text>
            </Pressable>
          </View>
        ) : null}

        {notice ? (
          <View style={[styles.banner, notice.ok ? styles.okBanner : styles.warnBanner]} testID="cron-notice">
            <Text style={[styles.bannerText, notice.ok ? styles.okText : styles.warnText]}>{notice.text}</Text>
          </View>
        ) : null}

        {loading && !jobs.length ? (
          <View style={styles.center}>
            <ActivityIndicator color={colors.accent} />
          </View>
        ) : null}

        {!loading && !jobs.length && !error ? (
          <View style={styles.center} testID="cron-empty">
            <Text style={styles.emptyTitle}>No scheduled jobs on the PC.</Text>
            <Text style={styles.emptyHint}>
              Create them on the PC with `hermes cron create …`, or ask Hermes in a chat — they show up here.
            </Text>
          </View>
        ) : null}

        {jobs.map((job) => {
          const status = jobStatus(job);
          const badge = badgeMap(colors)[status];
          const next = nextRunIn(job.next_run_at, now);
          const repeat = repeatLabel(job);
          return (
            <View key={job.id} style={styles.card} testID={`cron-job-${job.id}`}>
              <View style={styles.cardTop}>
                <Text style={styles.name} numberOfLines={2}>
                  {job.name}
                </Text>
                <View style={[styles.badge, { backgroundColor: badge.bg }]}>
                  <Text style={[styles.badgeText, { color: badge.fg }]}>{statusLabel(status)}</Text>
                </View>
              </View>

              <Text style={styles.schedule}>{job.schedule_display || '—'}</Text>

              <View style={styles.metaRow}>
                <Text style={styles.meta}>
                  {status === 'paused' ? 'Paused — no next run' : next ? `Next ${next}` : 'No next run'}
                </Text>
                {job.next_run_at && status !== 'paused' ? (
                  <Text style={styles.metaMuted}>{absolute(job.next_run_at)}</Text>
                ) : null}
              </View>

              <Text style={styles.meta}>
                {lastRunLabel(job, now)}
                {repeat ? ` · ${repeat}` : ''}
              </Text>
              <Text style={styles.metaMuted}>{jobKindLabel(job)}</Text>

              <View style={styles.actions}>
                {status === 'paused' ? (
                  <ActionButton
                    icon={<Play size={16} color={colors.accent} />}
                    label="Resume"
                    busy={busy === `${job.id}:resume`}
                    onPress={() => confirm(job, 'resume')}
                    testID={`cron-resume-${job.id}`}
                  />
                ) : (
                  <ActionButton
                    icon={<Pause size={16} color={colors.accent} />}
                    label="Pause"
                    busy={busy === `${job.id}:pause`}
                    onPress={() => confirm(job, 'pause')}
                    testID={`cron-pause-${job.id}`}
                  />
                )}
                <ActionButton
                  icon={<Play size={16} color={colors.accent} />}
                  label="Run now"
                  busy={busy === `${job.id}:run`}
                  onPress={() => confirm(job, 'run')}
                  testID={`cron-run-${job.id}`}
                />
              </View>
            </View>
          );
        })}
      </ScrollView>
    </SafeAreaView>
  );
}

function ActionButton({
  icon,
  label,
  busy,
  onPress,
  testID,
}: {
  icon: React.ReactNode;
  label: string;
  busy: boolean;
  onPress: () => void;
  testID: string;
}) {
  const styles = useThemedStyles(makeStyles);
  const colors = usePalette();
  return (
    <Pressable
      onPress={onPress}
      disabled={busy}
      style={({ pressed }) => [styles.button, pressed && { backgroundColor: colors.surfaceMuted }]}
      testID={testID}
    >
      {busy ? <ActivityIndicator size="small" color={colors.accent} /> : icon}
      <Text style={styles.buttonText}>{label}</Text>
    </Pressable>
  );
}

/** "Nov 20, 3:00 AM" in the phone's locale — the countdown alone cannot be planned around. */
function absolute(iso: string): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  return new Date(t).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

/** The CLI's last non-empty line, capped — its output ends with the sentence that matters. */
function oneLine(text: string | null | undefined, max = 160): string {
  const line = (text ?? '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .pop();
  if (!line) return '';
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

const makeStyles = (colors: Palette) => StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.bg },
  body: { padding: spacing.md, gap: spacing.sm, paddingBottom: spacing.xxl },
  lead: { fontSize: type.meta, color: colors.muted, lineHeight: 18 },
  banner: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
    backgroundColor: colors.warnSoft,
    borderRadius: radii.sm,
    padding: spacing.sm,
  },
  okBanner: { backgroundColor: colors.successSoft },
  warnBanner: { backgroundColor: colors.warnSoft },
  bannerText: { flex: 1, color: colors.warnText, fontSize: type.meta, lineHeight: 18 },
  okText: { color: colors.successText },
  warnText: { color: colors.warnText },
  retry: { color: colors.accent, fontSize: type.meta, fontWeight: weight.semibold },
  center: { paddingVertical: spacing.xl, alignItems: 'center', gap: spacing.xs },
  emptyTitle: { fontSize: type.body, color: colors.text, fontWeight: weight.semibold, textAlign: 'center' },
  emptyHint: { fontSize: type.meta, color: colors.muted, textAlign: 'center', lineHeight: 18 },
  card: { backgroundColor: colors.surface, borderRadius: radii.md, padding: spacing.md, gap: spacing.xxs },
  cardTop: { flexDirection: 'row', alignItems: 'flex-start', gap: spacing.sm },
  name: { flex: 1, fontSize: type.body, color: colors.text, fontWeight: weight.semibold },
  badge: { paddingHorizontal: 8, paddingVertical: 2, borderRadius: radii.pill },
  badgeText: { fontSize: 12, fontWeight: weight.semibold },
  schedule: { fontSize: type.meta, color: colors.text },
  metaRow: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', gap: spacing.xs },
  meta: { fontSize: type.meta, color: colors.muted },
  metaMuted: { fontSize: 12, color: colors.muted },
  actions: { flexDirection: 'row', gap: spacing.xs, marginTop: spacing.xs },
  button: {
    flex: 1,
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    borderRadius: radii.pill,
    borderWidth: 1,
    borderColor: colors.border,
  },
  buttonText: { fontSize: type.body, color: colors.accent, fontWeight: weight.semibold },
});
