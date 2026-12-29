import React, { useEffect, useState } from 'react';
import { StyleSheet, Switch, Text, View } from 'react-native';
import { loadLockSettings, readDeviceAuth, saveLockSettings, unlock } from '../security/app-lock';
import type { LockSettings } from '../security/lock-policy';
import { INITIAL_SETTINGS, locksApp, reduceSettings } from '../settings/prefs';
import { radii, spacing, type, weight, lineHeight, usePalette, useThemedStyles, type Palette } from '../theme';

/** Settings → Security: the app lock, unlock-to-send and what a notification may reveal. */
export function SecurityCard() {
  const styles = useThemedStyles(makeStyles);
  const [settings, setSettings] = useState<LockSettings>(INITIAL_SETTINGS);
  const [available, setAvailable] = useState(true);

  useEffect(() => {
    void loadLockSettings().then(setSettings);
    void readDeviceAuth().then((d) => setAvailable(d.enrolled));
  }, []);

  const change = async (key: keyof LockSettings, value: boolean) => {
    // Relaxing a lock needs the current owner to unlock first; opting into one (or into previews)
    // does not — nobody gains access by making the phone stricter.
    if (!value && key !== 'notifyPreview' && !(await unlock(true, 'Unlock to change security settings'))) return;
    const next = reduceSettings(settings, { type: 'set', key, value });
    if (next === settings) return;
    setSettings(next);
    // Saving also pushes the flags into the background service, which draws reply cards on its own.
    await saveLockSettings(next);
  };

  return (
    <View style={styles.card} testID="account-security">
      {/* Hermes has no phone-side tool approvals, so the old "unlock to approve" switch is gone. */}
      <Row
        title="Lock app on open"
        meta="Ask again after 5 minutes in the background"
        value={settings.lockOpen}
        onChange={(v) => void change('lockOpen', v)}
        testID="lock-open"
      />
      <Row
        title="Unlock to send"
        meta="Fingerprint / PIN every time a message leaves this phone — also for a reply typed on the notification"
        value={settings.lockSend}
        onChange={(v) => void change('lockSend', v)}
        testID="lock-send"
      />
      <Row
        title="Show reply text in notifications"
        meta="Off: the card says only «Hermes replied». On: the first line, without markup — still hidden while the phone is locked and a lock above is on"
        value={settings.notifyPreview}
        onChange={(v) => void change('notifyPreview', v)}
        testID="notify-preview"
      />
      {!available ? (
        <Text style={styles.warn}>
          No fingerprint or screen lock is set up on this phone, so the locks above cannot ask for
          anything yet — messages still go out, and reply cards stay hidden on the lock screen. Set
          one up in Android settings.
        </Text>
      ) : null}
      {available && locksApp(settings) ? (
        <Text style={styles.hint}>
          While this phone is locked, reply cards from Hermes show no text at all — a lock that hides
          the app must hide what it would say too.
        </Text>
      ) : null}
    </View>
  );
}

function Row(props: {
  title: string;
  meta: string;
  value: boolean;
  onChange: (v: boolean) => void;
  testID?: string;
}) {
  const styles = useThemedStyles(makeStyles);
  const colors = usePalette();
  return (
    <View style={styles.row}>
      <View style={styles.rowBody}>
        <Text style={styles.title}>{props.title}</Text>
        <Text style={styles.meta}>{props.meta}</Text>
      </View>
      <Switch
        value={props.value}
        onValueChange={props.onChange}
        trackColor={{ true: colors.accent, false: colors.border }}
        accessibilityLabel={props.title}
        testID={props.testID}
      />
    </View>
  );
}

const makeStyles = (colors: Palette) => StyleSheet.create({
  card: {
    backgroundColor: colors.surface,
    borderRadius: radii.md,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    padding: spacing.md,
    marginBottom: spacing.md,
    gap: spacing.sm,
  },
  label: { color: colors.muted, fontSize: type.meta, fontWeight: weight.semibold, textTransform: 'uppercase' },
  row: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, minHeight: 48 },
  rowBody: { flex: 1 },
  title: { color: colors.text, fontSize: type.body },
  meta: { color: colors.muted, fontSize: type.meta, marginTop: spacing.xxs },
  warn: { color: colors.warn, fontSize: type.meta, lineHeight: lineHeight.meta },
  hint: { color: colors.muted, fontSize: type.meta, lineHeight: lineHeight.meta },
});
