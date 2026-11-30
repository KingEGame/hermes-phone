import React, { useEffect, useState } from 'react';
import { Alert, Modal, Pressable, ScrollView, StyleSheet, Switch, Text, TextInput, View } from 'react-native';
import { SecurityCard } from '../components/SecurityCard';
import { NodeSettingsCard } from '../node/NodeSettingsCard';
import { PhoneToolsCard } from '../phoneTools/PhoneToolsCard';
import { DeskSettingsCard } from '../desk/DeskSettingsCard';
import { HubSwitcher, hubName } from '../components/HubSwitcher';
import { SttLanguagePicker } from '../components/SttLanguagePicker';
import { appVersion, useBridge } from '../bridge/BridgeProvider';
import { isBridgeError } from '../bridge/client';
import { HermesSpeech } from '../../modules/hermes-speech';
import { HermesWidget } from '../../modules/hermes-widget';
import type { HubRecord } from '../bridge/pairing';
import type { ScreenProps } from '../navigation/types';
import { tabBarOf } from '../navigation/crossTab';
import { pcThemeForPhoneTheme, radii, spacing, type, useTheme, weight, usePalette, useThemedStyles, type Palette } from '../theme';

function uptime(sec: number): string {
  if (sec < 3600) return `${Math.round(sec / 60)} min`;
  if (sec < 86400) return `${Math.round(sec / 3600)} h`;
  return `${Math.round(sec / 86400)} d`;
}

/**
 * The PC's own words for a failed theme write.
 *
 * `POST /v1/theme` answers 409/503 `THEME_WRITE_FAILED`-style codes when its `settings.json` cannot
 * be written and 404 `THEME_NOT_FOUND` for an id it does not offer; showing status + code + message
 * is the honest version of "the change did not stick" — never a silent no-op.
 */
function themeWriteError(err: unknown): string {
  if (isBridgeError(err)) {
    const head = err.status ? `${err.status} ${err.code}` : err.code;
    return `The PC did not save the choice (${head}): ${err.message}`;
  }
  return `The PC did not save the choice: ${err instanceof Error ? err.message : String(err)}`;
}

export function SettingsScreen({ navigation }: ScreenProps<'Settings'>) {
  const styles = useThemedStyles(makeStyles);
  const colors = usePalette();
  const bridge = useBridge();
  const { palette, themes, theme: activeTheme, setTheme, syncWithPC, setSyncWithPC } = useTheme();
  const [checking, setChecking] = useState(false);
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [renaming, setRenaming] = useState<HubRecord | null>(null);
  const [renameText, setRenameText] = useState('');
  const [widgetPlaced, setWidgetPlaced] = useState(false);
  const [savingTheme, setSavingTheme] = useState<string | null>(null);
  const [themeError, setThemeError] = useState<string | null>(null);
  const [themeHint, setThemeHint] = useState<string | null>(null);
  const h = bridge.health;

  /**
   * Pick a palette. Applies at once (the provider is the render source, so every migrated screen
   * repaints without a restart) and persists through the provider. With «Sync with PC» on, the
   * choice is also written to the PC — under the PC id this palette stands in for, so the PC's
   * `theme.changed` answer comes back to the same palette instead of a different one.
   */
  const pickTheme = async (id: string) => {
    setThemeError(null);
    setThemeHint(null);
    setTheme(id);
    if (!syncWithPC) return;
    const pcId = pcThemeForPhoneTheme(id);
    if (!pcId) {
      const name = themes.find((t) => t.id === id)?.name ?? id;
      setThemeHint(`«${name}» has no counterpart among the PC's themes, so only this phone changed.`);
      return;
    }
    setSavingTheme(id);
    try {
      await bridge.client.setTheme(pcId);
    } catch (err) {
      setThemeError(themeWriteError(err));
    } finally {
      setSavingTheme(null);
    }
  };

  useEffect(() => {
    setWidgetPlaced(HermesWidget.available && HermesWidget.hasWidgets());
  }, []);

  /**
   * Put the tile on the launcher. The request-pin API asks the launcher to show its own "add this
   * widget?" prompt — the user still confirms there — so a `false` only means this launcher cannot
   * be asked, and the note says how to add it by hand.
   */
  const addWidget = () => {
    if (HermesWidget.hasWidgets()) {
      setWidgetPlaced(true);
      return;
    }
    if (HermesWidget.requestPin()) return;
    Alert.alert(
      'Add the widget by hand',
      'Long-press an empty spot on your home screen, choose Widgets, then «Hermes: сессии и быстрые действия».',
    );
  };

  const check = async () => {
    setChecking(true);
    await bridge.reresolve();
    await bridge.refreshHealth();
    setChecking(false);
  };
  useEffect(() => {
    void check();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const confirmRemove = (hub: HubRecord) => {
    const active = hub.key === bridge.activeHubKey;
    Alert.alert(
      `Disconnect ${hubName(hub)}?`,
      active
        ? 'Its token is revoked on that PC and this phone forgets it. Other paired PCs stay.'
        : 'Its token is revoked on that PC and this phone forgets it.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Disconnect',
          style: 'destructive',
          onPress: async () => {
            const more = await bridge.removeHub(hub.key).catch(() => true);
            if (!more) navigation.reset({ index: 0, routes: [{ name: 'Pair' }] });
          },
        },
      ],
    );
  };

  const unpair = () =>
    Alert.alert('Disconnect this phone?', 'You will need a new code from the PC to connect again.', [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Disconnect',
        style: 'destructive',
        onPress: async () => {
          const more = await bridge.unpair().catch(() => false);
          navigation.reset({ index: 0, routes: [{ name: more ? 'Home' : 'Pair' }] });
        },
      },
    ]);

  const startRename = (hub: HubRecord) => {
    setRenameText(hub.pcName ?? '');
    setRenaming(hub);
  };

  const commitRename = async () => {
    const hub = renaming;
    if (!hub) return;
    setRenaming(null);
    await bridge.renameHub(hub.key, renameText).catch(() => undefined);
  };

  return (
    <ScrollView style={styles.root} contentContainerStyle={styles.body}>
      <Text style={styles.section}>Appearance</Text>
      <View style={styles.card} testID="theme-section">
        {themes.map((t) => {
          const active = t.id === activeTheme.id;
          return (
            <Pressable
              key={t.id}
              style={[
                styles.themeRow,
                active && {
                  borderColor: palette.accent,
                  backgroundColor: palette.surfaceMuted,
                },
              ]}
              onPress={() => void pickTheme(t.id)}
              accessibilityRole="radio"
              accessibilityState={{ selected: active }}
              testID={`theme-option-${t.id}`}
            >
              {/* The three colours say what the palette looks like before the tap. */}
              <View style={styles.swatches}>
                {t.previewColors.map((c) => (
                  <View key={c} style={[styles.swatch, { backgroundColor: c }]} />
                ))}
              </View>
              <View style={styles.themeText}>
                <View style={styles.themeTitleRow}>
                  <Text style={[styles.themeName, active && { color: palette.text }]}>{t.name}</Text>
                  {active ? (
                    <Text
                      style={[styles.themeBadge, { color: palette.accent, backgroundColor: palette.accentSoft }]}
                    >
                      active
                    </Text>
                  ) : null}
                </View>
                <Text style={[styles.themeDescription, active && { color: palette.muted }]}>
                  {t.description}
                </Text>
              </View>
              {savingTheme === t.id ? (
                <Text style={[styles.themeSaving, active && { color: palette.muted }]}>saving…</Text>
              ) : null}
            </Pressable>
          );
        })}

        <View style={[styles.row, { marginTop: spacing.xs }]}>
          <Text style={[styles.rowLabel, { flex: 1, color: colors.text }]}>Sync with PC</Text>
          <Switch
            value={syncWithPC}
            onValueChange={(v) => {
              setSyncWithPC(v);
              if (!v) {
                setThemeError(null);
                setThemeHint(null);
              }
            }}
            testID="theme-sync"
          />
        </View>
        <Text style={styles.note}>
          {syncWithPC
            ? 'On. A theme change on the PC arrives here and applies without a restart, and a pick here is remembered on the PC so the other paired phones follow it. The desktop keeps its own dashboard theme.'
            : 'Off. The PC’s theme is ignored and your pick here is not written to it — this phone keeps its own palette.'}
        </Text>
        {themeHint ? <Text style={styles.note}>{themeHint}</Text> : null}
        {themeError ? <Text style={styles.error} testID="theme-error">{themeError}</Text> : null}
        <Text style={styles.note}>
          Applies at once. Screens that still ship the built-in colours keep them until each is
          migrated; this section, the tab bar and the status bar follow every change.
        </Text>
      </View>

      <Text style={styles.section}>Computers</Text>
      <View style={styles.card}>
        {bridge.hubs.map((hub) => {
          const active = hub.key === bridge.activeHubKey;
          return (
            <View key={hub.key} style={styles.hubRow}>
              <Pressable
                style={styles.hubMain}
                onPress={() => void bridge.switchHub(hub.key).catch(() => undefined)}
                testID={`hub-pick-${hub.key}`}
              >
                <View style={styles.hubTitleRow}>
                  <Text style={[styles.hubName, active && { color: colors.accent }]} numberOfLines={1}>
                    {hubName(hub)}
                  </Text>
                  {active ? <Text style={styles.hubBadge}>in use</Text> : null}
                </View>
                <Text style={styles.hubUrl} numberOfLines={1}>
                  {hub.baseUrl}
                </Text>
              </Pressable>
              <Pressable onPress={() => startRename(hub)} hitSlop={8} testID={`hub-rename-${hub.key}`}>
                <Text style={styles.smallAction}>Rename</Text>
              </Pressable>
              <Pressable onPress={() => confirmRemove(hub)} hitSlop={8} testID={`hub-disconnect-${hub.key}`}>
                <Text style={[styles.smallAction, { color: colors.danger }]}>Disconnect</Text>
              </Pressable>
            </View>
          );
        })}
        {bridge.hubs.length === 0 ? <Text style={styles.note}>No PC paired yet.</Text> : null}
        <Pressable style={styles.button} onPress={() => navigation.navigate('Pair')} testID="pair-another">
          <Text style={styles.buttonText}>Pair another PC</Text>
        </Pressable>
        <Text style={styles.note}>
          Chats, the live socket and background notifications all follow the PC in use. Switching never moves
          history: it stays on each PC.
        </Text>
      </View>

      <Text style={styles.section}>In use</Text>
      <View style={styles.card}>
        <Row label="Name" value={bridge.pairing.pcName ?? '—'} />
        <Row
          label="Using"
          value={bridge.activeUrl ? `${bridge.activeUrl} · ${bridge.activeKind === 'lan' ? 'Wi-Fi' : bridge.activeKind === 'tailscale' ? 'Tailscale' : 'name'}` : '—'}
          mono
        />
        <Row label="Known addresses" value={bridge.pairing.addresses.join('\n') || '—'} mono />
        <Row label="Connection" value={bridge.connection} />
        <Row label="Gateway" value={h ? `up ${uptime(h.hub.uptimeSec)} · API v${h.apiVersion}` : checking ? 'checking…' : 'unreachable'} />
        {h ? <Row label="Paired phones" value={String(h.pairing.devicesPaired)} /> : null}
        {h ? <Row label="Live clients" value={String(h.clients)} /> : null}
        {bridge.lastError ? <Text style={styles.error}>{bridge.lastError}</Text> : null}
        <Pressable style={styles.button} onPress={() => void check()}>
          <Text style={styles.buttonText}>{checking ? 'Checking…' : 'Check connection'}</Text>
        </Pressable>
      </View>

      <Text style={styles.section}>Automation</Text>
      <View style={styles.card}>
        <Pressable style={styles.button} onPress={() => navigation.navigate('Cron')} testID="open-cron">
          <Text style={styles.buttonText}>Scheduled jobs</Text>
        </Pressable>
        <Text style={styles.note}>
          Cron jobs on this PC: what is scheduled, when it runs next, and pause / resume / run — the PC's own
          scheduler does the work.
        </Text>
      </View>

      <Text style={styles.section}>Memory</Text>
      <View style={styles.card}>
        <Pressable style={styles.button} onPress={() => tabBarOf(navigation)?.navigate('Home', { screen: 'Memory' })} testID="open-memory">
          <Text style={styles.buttonText}>What Hermes knows</Text>
        </Pressable>
        <Text style={styles.note}>
          Search what Hermes kept from earlier sessions on the PC: facts about you and one note per project
          session, with the day and project each came from. Read-only — nothing here can change your memory.
        </Text>
      </View>

      <Text style={styles.section}>Tasks</Text>
      <View style={styles.card}>
        <Pressable style={styles.button} onPress={() => navigation.navigate('Tasks')} testID="open-tasks">
          <Text style={styles.buttonText}>Task board</Text>
        </Pressable>
        <Text style={styles.note}>
          The PC's kanban boards: columns by status, tap a card for its description, the last run's
          summary and the comment timeline. Read-only — work moves on the PC.
        </Text>
      </View>

      <Text style={styles.section}>Slash commands</Text>
      <View style={styles.card}>
        <Pressable style={styles.button} onPress={() => navigation.navigate('Commands')} testID="open-commands">
          <Text style={styles.buttonText}>Command reference</Text>
        </Pressable>
        <Text style={styles.note}>
          Every slash command the PC's gateway offers, grouped by category, with a search over names,
          aliases and descriptions. Tap one to copy it — then paste it into the chat and add the arguments.
        </Text>
      </View>

      <Text style={styles.section}>Audio recording</Text>
      <View style={styles.card}>
        <Pressable style={styles.button} onPress={() => tabBarOf(navigation)?.navigate('Sessions', { screen: 'Record' })}>
          <Text style={styles.buttonText}>Record a conversation</Text>
        </Pressable>
        <Text style={styles.note}>Press and hold to record; file is uploaded to the PC when done.</Text>
      </View>

      <Text style={styles.section}>Dictation</Text>
      <View style={styles.card}>
        <Row label="Available" value={HermesSpeech.isAvailable() ? 'Yes' : 'No'} />
        <Row label="On-device" value={HermesSpeech.onDeviceAvailable() ? 'Yes' : 'No'} />
        <SttLanguagePicker />
      </View>

      <Text style={styles.section}>Voice</Text>
      <View style={styles.card}>
        <View style={styles.row}>
          <Text style={[styles.rowLabel, { flex: 1, color: colors.text }]}>Answer with a voice note</Text>
          <Switch
            value={bridge.voiceReplies}
            onValueChange={(v) => void bridge.setVoiceReplies(v)}
            testID="voice-replies"
          />
        </View>
        <Text style={styles.note}>
          {bridge.voiceReplies
            ? 'The PC speaks each reply with its own text-to-speech; the chat shows a ▶ player next to the text. Off is the default — the switch rides every message you send.'
            : 'Off. Turn it on and Hermes answers with the PC\'s own text-to-speech: a ▶ player appears in the chat next to the written reply.'}
        </Text>
        <View style={[styles.row, { marginTop: spacing.xs }]}>
          <Text style={[styles.rowLabel, { flex: 1, color: colors.text }]}>Wake word — «Привет, Гермес»</Text>
          <Switch
            value={bridge.wakeWord}
            onValueChange={(v) => void bridge.setWakeWord(v)}
            disabled={!HermesSpeech.available}
            testID="wake-word"
          />
        </View>
        <Text style={styles.note} testID="wake-word-note">
          {!HermesSpeech.available
            ? 'This build has no speech recognition on the phone, so the wake word is unavailable.'
            : bridge.wakeWord
              ? `On, while the app is open: the phone listens for the phrase and opens the last chat in «Разговор» without a tap. ${
                  HermesSpeech.onDeviceAvailable()
                    ? 'Recognition runs on this phone (the engine\'s own offline mode) and the phrase is matched here — it is not sent anywhere.'
                    : 'This phone has no offline engine, so its speech service may recognise the phrase in the cloud.'
                } The microphone stays in use, Android shows its indicator in the status bar the whole time, and that listening costs battery. Turn it off when the phone is in a pocket.`
              : 'Off. Turn it on to start a dialogue by saying the phrase instead of tapping — the phone keeps the microphone for as long as the app is open (the OS shows a mic indicator in the status bar) and that costs battery.'}
        </Text>
        <Text style={styles.note}>
          «Разговор» in a chat speaks each reply and reopens the mic by itself — the chat pill above the composer
          starts it. The wake word turns voice replies on with it.
        </Text>
      </View>

      <Text style={styles.section}>Notifications</Text>
      <View style={styles.card}>
        <View style={styles.row}>
          <Text style={[styles.rowLabel, { flex: 1, color: colors.text }]}>Notify when Hermes replies</Text>
          <Switch
            value={bridge.backgroundNotify}
            onValueChange={(v) => void bridge.setBackgroundNotify(v)}
            disabled={!bridge.backgroundAvailable}
            testID="bg-notify"
          />
        </View>
        <Text style={styles.note}>
          {bridge.backgroundAvailable
            ? 'Keeps a quiet connection to the PC in use while the app is closed and notifies you when a chat from this phone gets an answer. Android shows a silent "connected" notification while it runs.'
            : 'Not available in this build.'}
        </Text>
      </View>

      <NodeSettingsCard />

      <PhoneToolsCard />

      <DeskSettingsCard onOpen={() => tabBarOf(navigation)?.navigate('Home', { screen: 'Desk' })} />

      <Text style={styles.section}>Home screen</Text>
      <View style={styles.card}>
        <Pressable
          style={styles.button}
          onPress={addWidget}
          disabled={!HermesWidget.available}
          testID="pin-widget"
        >
          <Text style={styles.buttonText}>
            {!HermesWidget.available
              ? 'Not available in this build'
              : widgetPlaced
                ? 'Widget is on the home screen'
                : 'Add widget to home screen'}
          </Text>
        </Pressable>
        <Text style={styles.note}>
          {HermesWidget.available
            ? 'The tile shows how many sessions the PC is running right now and when it last did something, with «Новый чат» and «Диктовка» one tap away. Live while the background connection is on; ↻ asks the PC for a fresh picture. It never shows a reply text.'
            : 'This build is missing the widget module, so the tile cannot be added here.'}
        </Text>
      </View>

      <Text style={styles.section}>Security</Text>
      <SecurityCard />

      <Text style={styles.section}>Device</Text>
      <View style={styles.card}>
        <Row label="App version" value={appVersion()} />
        <Row label="Device id" value={bridge.pairing.deviceId ?? '—'} mono />
        <Pressable style={[styles.button, styles.danger]} onPress={unpair} testID="unpair" disabled={!bridge.activeHubKey}>
          <Text style={[styles.buttonText, { color: colors.danger }]}>Disconnect from this PC</Text>
        </Pressable>
        <Pressable style={styles.button} onPress={() => setSwitcherOpen(true)} testID="open-hub-switcher">
          <Text style={styles.buttonText}>Switch computer</Text>
        </Pressable>
      </View>

      <HubSwitcher
        visible={switcherOpen}
        hubs={bridge.hubs}
        activeKey={bridge.activeHubKey}
        onPick={(key) => {
          setSwitcherOpen(false);
          void bridge.switchHub(key).catch(() => undefined);
        }}
        onPair={() => {
          setSwitcherOpen(false);
          navigation.navigate('Pair');
        }}
        onManage={() => setSwitcherOpen(false)}
        onClose={() => setSwitcherOpen(false)}
      />

      <Modal visible={renaming != null} transparent animationType="fade" onRequestClose={() => setRenaming(null)}>
        <View style={styles.renameBackdrop}>
          <View style={styles.renameCard}>
            <Text style={styles.renameTitle}>Name this computer</Text>
            <Text style={styles.note}>Shown in the Sessions header and the switcher. Leave empty for the PC's own name.</Text>
            <TextInput
              style={styles.renameInput}
              value={renameText}
              onChangeText={setRenameText}
              placeholder={renaming ? hubName(renaming) : 'PC'}
              placeholderTextColor={colors.muted}
              autoFocus
              autoCapitalize="none"
              autoCorrect={false}
              returnKeyType="done"
              onSubmitEditing={() => void commitRename()}
              testID="hub-rename-input"
            />
            <View style={styles.renameActions}>
              <Pressable style={styles.renameBtn} onPress={() => setRenaming(null)}>
                <Text style={[styles.buttonText, { color: colors.muted }]}>Cancel</Text>
              </Pressable>
              <Pressable style={styles.renameBtn} onPress={() => void commitRename()} testID="hub-rename-save">
                <Text style={styles.buttonText}>Save</Text>
              </Pressable>
            </View>
          </View>
        </View>
      </Modal>
    </ScrollView>
  );
}

function Row({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  const styles = useThemedStyles(makeStyles);
  return (
    <View style={styles.row}>
      <Text style={styles.rowLabel}>{label}</Text>
      <Text selectable style={[styles.rowValue, mono && styles.mono]} numberOfLines={4}>
        {value}
      </Text>
    </View>
  );
}

const makeStyles = (colors: Palette) => StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.bg },
  body: { padding: spacing.md, gap: spacing.xs, paddingBottom: spacing.xxl },
  section: {
    fontSize: type.section,
    color: colors.muted,
    fontWeight: weight.semibold,
    marginTop: spacing.md,
    textTransform: 'uppercase',
  },
  card: { backgroundColor: colors.surface, borderRadius: radii.md, padding: spacing.md, gap: spacing.sm },
  // One palette per row: three colour chips, name, description; the active row is ringed in the accent.
  themeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingVertical: spacing.xs,
    paddingHorizontal: spacing.xs,
    borderRadius: radii.sm,
    borderWidth: 1,
    borderColor: 'transparent',
  },
  swatches: { flexDirection: 'row', gap: 3 },
  swatch: {
    width: 14,
    height: 26,
    borderRadius: 4,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: 'rgba(0,0,0,0.2)',
  },
  themeText: { flex: 1 },
  themeTitleRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  themeName: { fontSize: type.body, color: colors.text, fontWeight: weight.semibold },
  themeBadge: {
    fontSize: 11,
    borderRadius: radii.pill,
    paddingHorizontal: 8,
    paddingVertical: 1,
    overflow: 'hidden',
  },
  themeDescription: { fontSize: type.meta, color: colors.muted, lineHeight: 18 },
  themeSaving: { fontSize: 11, color: colors.muted },
  row: { flexDirection: 'row', justifyContent: 'space-between', gap: spacing.md },
  rowLabel: { fontSize: type.body, color: colors.muted },
  rowValue: { flexShrink: 1, fontSize: type.body, color: colors.text, textAlign: 'right' },
  mono: { fontFamily: 'monospace', fontSize: type.meta },
  note: { fontSize: type.meta, color: colors.muted, lineHeight: 18 },
  error: { color: colors.dangerText, fontSize: type.meta, lineHeight: 18 },
  button: {
    minHeight: 44,
    borderRadius: radii.pill,
    borderWidth: 1,
    borderColor: colors.border,
    alignItems: 'center',
    justifyContent: 'center',
  },
  danger: { borderColor: colors.dangerSoft },
  buttonText: { fontSize: type.body, color: colors.accent, fontWeight: weight.semibold },
  hubRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingVertical: spacing.xs,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.border,
  },
  hubMain: { flex: 1 },
  hubTitleRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  hubName: { flexShrink: 1, fontSize: type.body, color: colors.text, fontWeight: weight.semibold },
  hubBadge: {
    fontSize: 11,
    color: colors.accent,
    backgroundColor: colors.accentSoft,
    borderRadius: radii.pill,
    paddingHorizontal: 8,
    paddingVertical: 1,
    overflow: 'hidden',
  },
  hubUrl: { fontSize: 12, color: colors.muted },
  smallAction: { fontSize: type.meta, color: colors.accent, fontWeight: weight.semibold },
  renameBackdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.32)', justifyContent: 'center', padding: spacing.lg },
  renameCard: { backgroundColor: colors.surface, borderRadius: radii.md, padding: spacing.md, gap: spacing.sm },
  renameTitle: { fontSize: type.sub, fontWeight: weight.semibold, color: colors.text },
  renameInput: {
    backgroundColor: colors.surfaceMuted,
    borderRadius: radii.sm,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs,
    fontSize: type.body,
    color: colors.text,
  },
  renameActions: { flexDirection: 'row', justifyContent: 'flex-end', gap: spacing.sm },
  renameBtn: { minHeight: 40, minWidth: 88, alignItems: 'center', justifyContent: 'center' },
});
