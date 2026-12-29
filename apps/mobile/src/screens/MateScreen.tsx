/**
 * Mate presence mirror: always-on status screen for the Pixel 7.
 *
 * Dark theme, keepAwake when charging, large state indicator, current block + remaining,
 * last kick/brief, approve/deny buttons for pending approval.
 *
 * The phone is only a mirror — no decisions except approve/deny (sent as a regular
 * message with clientMessageId).
 */
import React, { useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  AppState,
  Pressable,
  ScrollView,
  StatusBar,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { activateKeepAwakeAsync, deactivateKeepAwake, useKeepAwake } from 'expo-keep-awake';
import { useBridge } from '../bridge/BridgeProvider';
import type { KickEvent, BriefEvent } from '../bridge/types';
import { newClientMessageId } from '../bridge/client';
import type { ScreenProps } from '../navigation/types';
import { FaceView } from '../face/FaceView';
import { liveFace } from '../face/liveFace';
import { useNode } from '../node/NodeProvider';
import { useMateLive } from '../node/useMateLive';
import { SensorSwitchesCard } from '../node/sensors/SensorSwitchesCard';
import { MateBrainCard } from '../mate/MateBrainCard';
import { LOCAL_QUIET_MS, PAUSE_MS, activeUntil, quietLine, type MateKind, type SensorTone } from '../node/view';
import { enableEntry, shouldAutoOpen } from '../node/onboarding';

/** The wizard opens by itself once per app run (a first visit); backing out of it must not bring it back in a loop. */
let wizardAutoOpened = false;

// ── dark palette for the always-on Mate screen ────────────────────────────────
const c = {
  bg: '#121212',
  surface: '#1e1e1e',
  surfaceMuted: '#2a2a2a',
  text: '#e1e3e6',
  muted: '#9aa0a6',
  border: '#333333',
  borderStrong: '#555555',
  onDark: '#ffffff',
  accent: '#1e6b4a',
  accentDim: '#155535',
  accentText: '#ffffff',
  danger: '#cf6679',
  dangerDim: '#5f2129',
  warn: '#f5b342',
  warnDim: '#5f4000',
};

type MateState = 'on_task' | 'off_task' | 'waiting_approval' | 'idle' | 'unknown';

interface StateConfig {
  label: string;
  color: string;
}

const STATE_CFG: Record<string, StateConfig> = {
  on_task: { label: 'On task', color: '#4caf50' },
  off_task: { label: 'Off task', color: '#ffa726' },
  waiting_approval: { label: 'Needs approval', color: '#42a5f5' },
  idle: { label: 'Idle', color: '#9e9e9e' },
};

function stateLabel(raw: string | null): string {
  return STATE_CFG[raw ?? '']?.label ?? 'Unknown';
}

function stateColor(raw: string | null): string {
  return STATE_CFG[raw ?? '']?.color ?? '#9e9e9e';
}

function ago(ts: string | null | undefined): string {
  if (!ts) return '';
  const t = Date.parse(ts);
  if (!t) return '';
  const diff = Date.now() - t;
  if (diff < 60_000) return 'just now';
  if (diff < 3600_000) return `${Math.floor(diff / 60_000)}m ago`;
  if (diff < 86400_000) return `${Math.floor(diff / 3600_000)}h ago`;
  return `${Math.floor(diff / 86400_000)}d ago`;
}

function formatBlockRemaining(name: string | null): string | null {
  if (!name) return null;
  // The block name from Mate is a task id or label — show it as-is for now.
  // Remaining time is not parsed from presence.json (Mate may add it later).
  return name;
}

/** Full-screen dark overlay for the awaiting approval state. */
function ApprovalOverlay({
  visible,
  onApprove,
  onDeny,
  approving,
}: {
  visible: boolean;
  onApprove: () => void;
  onDeny: () => void;
  approving: boolean;
}) {
  if (!visible) return null;
  return (
    <View style={styles.overlay}>
      <View style={styles.overlayCard}>
        <View style={[styles.overlayDot, { backgroundColor: '#42a5f5' }]} />
        <Text style={styles.overlayTitle}>Action needs approval</Text>
        <Text style={styles.overlaySub}>
          Mate is waiting for you to approve a DESTRUCTIVE action on the PC.
        </Text>
        <View style={styles.overlayButtons}>
          <Pressable
            style={[styles.overlayBtn, { backgroundColor: c.dangerDim }]}
            onPress={onDeny}
            disabled={approving}
          >
            <Text style={[styles.overlayBtnText, { color: c.danger }]}>
              {approving ? 'Sending…' : 'Deny'}
            </Text>
          </Pressable>
          <Pressable
            style={[styles.overlayBtn, { backgroundColor: c.accentDim }]}
            onPress={onApprove}
            disabled={approving}
          >
            <Text style={[styles.overlayBtnText, { color: c.accent }]}>
              {approving ? 'Sending…' : 'Approve'}
            </Text>
          </Pressable>
        </View>
      </View>
    </View>
  );
}

function EventCard({ icon, title, text, ts }: { icon: string; title: string; text: string | null | undefined; ts: string | null | undefined }) {
  if (!text && !ts) return null;
  return (
    <View style={styles.eventCard}>
      <Text style={styles.eventIcon}>{icon}</Text>
      <View style={{ flex: 1 }}>
        <Text style={styles.eventTitle}>{title}</Text>
        {text ? <Text style={styles.eventText} numberOfLines={2}>{text}</Text> : null}
        {ts ? <Text style={styles.eventTime}>{ago(ts)}</Text> : null}
      </View>
    </View>
  );
}

/** The Mate control panel («пульт»): the face, what Mate is doing, a live indicator per sensor, and the switches. */
const KIND_COLOR: Record<MateKind, string> = {
  speaking: '#42a5f5',
  seeing: '#42a5f5',
  listening: '#4caf50',
  quiet: '#9e9e9e',
  idle: '#4caf50',
  connecting: '#ffa726',
  offline: '#ef5350',
  off: '#757575',
  paused: '#ffa726',
  attention: '#ef5350',
};
const TONE_COLOR: Record<SensorTone, string> = {
  on: '#4caf50',
  idle: '#81c784',
  off: '#616161',
  warn: '#ffa726',
  absent: '#424242',
};

function PanelButton({ label, hint, onPress, disabled, testID }: { label: string; hint?: string; onPress: () => void; disabled?: boolean; testID: string }) {
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled}
      style={({ pressed }) => [styles.panelBtn, pressed && { opacity: 0.8 }, disabled && { opacity: 0.4 }]}
      testID={testID}
    >
      <Text style={styles.panelBtnLabel}>{label}</Text>
      {hint ? <Text style={styles.panelBtnHint}>{hint}</Text> : null}
    </Pressable>
  );
}

function MatePanel({ navigation }: { navigation: ScreenProps<'Mate'>['navigation'] }) {
  const node = useNode();
  const bridge = useBridge();
  const live = useMateLive();
  const face = useMemo(() => liveFace(), []);
  const paused = activeUntil(node.pausedUntil, live.nowMs) !== null;
  const localQuiet = activeUntil(node.quietUntil, live.nowMs) !== null;
  const canSwitch = node.ready && !!bridge.activeHubKey;

  return (
    <View style={styles.panel} testID="mate-panel">
      <View style={styles.panelFace}>
        <FaceView source={face} size={132} caption={false} />
      </View>
      <Text style={[styles.panelLine, { color: KIND_COLOR[live.status.kind] }]} testID="mate-status-line">
        {live.status.line}
      </Text>

      {!node.enabled ? (
        <View style={styles.panelRow}>
          <PanelButton
            label="Включить Mate"
            hint={enableEntry(node.onboarded) === 'wizard' ? 'сначала — настройка: разрешения и согласие' : 'лицо, голос, присутствие'}
            onPress={() => (enableEntry(node.onboarded) === 'wizard' ? navigation.navigate('MateSetup') : void node.setEnabled(true))}
            disabled={!canSwitch}
            testID="mate-enable"
          />
        </View>
      ) : null}

      <View style={styles.sensors} testID="mate-sensors">
        {live.sensors.map((s) => (
          <View key={s.id} style={styles.sensorRow} testID={`mate-sensor-${s.id}`}>
            <View style={[styles.sensorDot, { backgroundColor: TONE_COLOR[s.tone] }]} />
            <Text style={styles.sensorLabel}>{s.label}</Text>
            <Text style={[styles.sensorValue, s.tone === 'warn' && { color: c.warn }]} numberOfLines={1}>
              {s.value}
            </Text>
          </View>
        ))}
      </View>

      <SensorSwitchesCard />

      <MateBrainCard />

      <View style={styles.panelRow}>
        <PanelButton
          label={paused ? 'Возобновить' : 'Пауза на 1 ч'}
          hint={paused ? live.status.line : 'отпускает микрофон, камеру, динамик и датчики'}
          onPress={() => void (paused ? node.resume() : node.pause(PAUSE_MS))}
          disabled={!node.enabled && !paused}
          testID="mate-pause"
        />
      </View>
      <View style={styles.panelRow}>
        <PanelButton
          label={localQuiet ? 'Снять тихий режим' : 'Тихо на 8 ч'}
          hint={quietLine(live.pcQuietWindow, node.quietUntil, live.nowMs)}
          onPress={() => void node.setLocalQuiet(!localQuiet, LOCAL_QUIET_MS)}
          disabled={!node.enabled}
          testID="mate-quiet"
        />
      </View>
      <View style={styles.panelRow}>
        <PanelButton label="Настольный режим" hint="лицо на весь экран" onPress={() => navigation.navigate('Desk')} testID="mate-desk" />
        <PanelButton
          label="Настроить Mate"
          hint="разрешения, согласия, имя узла"
          onPress={() => navigation.navigate('MateSetup')}
          testID="mate-setup"
        />
      </View>
    </View>
  );
}

export function MateScreen({ navigation }: ScreenProps<'Mate'>) {
  const bridge = useBridge();
  const presence = bridge.mirror.presence;
  const node = useNode();

  // First visit with Mate off and never set up: straight to the wizard.
  useEffect(() => {
    if (shouldAutoOpen({ ready: node.ready, onboarded: node.onboarded, enabled: node.enabled, alreadyOpened: wizardAutoOpened })) {
      wizardAutoOpened = true;
      navigation.navigate('MateSetup');
    }
  }, [node.ready, node.onboarded, node.enabled, navigation]);

  // Keep awake while this screen is shown (always-on mode for charging Pixel)
  useKeepAwake();
  useEffect(() => {
    activateKeepAwakeAsync();
    return () => { deactivateKeepAwake(); };
  }, []);
  // Approve/deny state
  const [approving, setApproving] = useState(false);

  // Re-compute "ago" every 30s while visible
  const [, setTick] = useState(0);
  useEffect(() => {
    const iv = setInterval(() => setTick((t) => t + 1), 30_000);
    return () => clearInterval(iv);
  }, []);

  const needsApproval = presence?.state === 'waiting_approval';

  const sendApprove = async (approve: boolean) => {
    if (!bridge.pairing.token) return;
    setApproving(true);
    try {
      const text = approve ? '/approve' : '/deny';
      await bridge.send({}, text);
    } catch {
      // lastError in BridgeProvider will surface
    } finally {
      setApproving(false);
    }
  };

  const color = stateColor(presence?.state ?? null);
  const blockName = presence?.current_block ?? null;

  return (
    <View style={styles.root}>
      <StatusBar barStyle="light-content" backgroundColor={c.bg} />
      <ScrollView
        style={styles.scroll}
        contentContainerStyle={styles.body}
      >
        {/* Control panel: face, state, sensors, switches */}
        <MatePanel navigation={navigation} />

        {/* The PC side: Mate's presence mirror */}
        <Text style={styles.sectionLabel}>На ПК</Text>

        {/* Big state indicator */}
        <View style={styles.indicatorArea}>
          <View style={[styles.indicatorRing, { borderColor: color }]}>
            <View style={[styles.indicatorFill, { backgroundColor: color }]} />
          </View>
          <Text style={styles.stateLabel}>{stateLabel(presence?.state ?? null)}</Text>
          <Text style={styles.pcName}>{bridge.pairing.pcName ?? 'PC'}</Text>
          {presence?.updated_at ? (
            <Text style={styles.updatedAgo}>Updated {ago(presence.updated_at)}</Text>
          ) : null}
        </View>

        {/* Current block */}
        {blockName ? (
          <View style={styles.blockCard}>
            <Text style={styles.blockTitle}>Current block</Text>
            <Text style={styles.blockName}>{blockName}</Text>
          </View>
        ) : null}

        {/* Events */}
        <EventCard
          icon="📍"
          title="Last kick"
          text={presence?.last_kick?.text ?? null}
          ts={presence?.last_kick?.ts ?? null}
        />
        <EventCard
          icon="📋"
          title="Last brief"
          text={presence?.last_brief?.text ?? null}
          ts={presence?.last_brief?.ts ?? null}
        />

        {/* Connection status */}
        <View style={styles.connCard}>
          <Text style={styles.connLabel}>
            {bridge.connection === 'online' ? '🟢 Connected' :
             bridge.connection === 'connecting' ? '🟡 Connecting…' :
             bridge.connection === 'offline' ? '🔴 Offline' :
             bridge.connection === 'revoked' ? '⚫ Revoked' : '⚪ Not paired'}
          </Text>
        </View>

        {/* Bottom padding for overlay */}
        {needsApproval ? <View style={{ height: 200 }} /> : null}
      </ScrollView>

      {/* Approval overlay */}
      <ApprovalOverlay
        visible={needsApproval}
        onApprove={() => void sendApprove(true)}
        onDeny={() => void sendApprove(false)}
        approving={approving}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  panel: { width: '100%', alignItems: 'center', gap: 12, marginBottom: 8 },
  panelFace: { borderRadius: 16, overflow: 'hidden' },
  panelLine: { fontSize: 24, fontWeight: '600' },
  sensors: { width: '100%', backgroundColor: c.surface, borderRadius: 12, borderWidth: 1, borderColor: c.border, paddingHorizontal: 16, paddingVertical: 4 },
  sensorRow: { flexDirection: 'row', alignItems: 'center', gap: 10, minHeight: 44 },
  sensorDot: { width: 10, height: 10, borderRadius: 5 },
  sensorLabel: { fontSize: 15, color: c.text, flex: 1 },
  sensorValue: { fontSize: 14, color: c.muted, flexShrink: 1, textAlign: 'right' },
  panelRow: { width: '100%', flexDirection: 'row', gap: 12 },
  panelBtn: { flex: 1, minHeight: 56, backgroundColor: c.surfaceMuted, borderRadius: 12, borderWidth: 1, borderColor: c.border, paddingHorizontal: 14, paddingVertical: 10, justifyContent: 'center' },
  panelBtnLabel: { fontSize: 15, fontWeight: '600', color: c.text },
  panelBtnHint: { fontSize: 12, color: c.muted, marginTop: 2 },
  sectionLabel: { alignSelf: 'flex-start', fontSize: 12, fontWeight: '600', color: c.muted, textTransform: 'uppercase', letterSpacing: 1, marginTop: 16, marginBottom: 4 },
  root: {
    flex: 1,
    backgroundColor: c.bg,
  },
  scroll: {
    flex: 1,
  },
  body: {
    padding: 24,
    alignItems: 'center',
  },
  indicatorArea: {
    alignItems: 'center',
    marginTop: 16,
    marginBottom: 32,
  },
  indicatorRing: {
    width: 88,
    height: 88,
    borderRadius: 44,
    borderWidth: 4,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 12,
  },
  indicatorFill: {
    width: 64,
    height: 64,
    borderRadius: 32,
  },
  stateLabel: {
    fontSize: 24,
    fontWeight: '600',
    color: c.text,
    marginBottom: 4,
  },
  pcName: {
    fontSize: 14,
    color: c.muted,
    marginBottom: 4,
  },
  updatedAgo: {
    fontSize: 12,
    color: c.muted,
  },
  blockCard: {
    width: '100%',
    backgroundColor: c.surface,
    borderRadius: 12,
    padding: 16,
    marginBottom: 12,
    borderWidth: 1,
    borderColor: c.border,
  },
  blockTitle: {
    fontSize: 12,
    fontWeight: '600',
    color: c.muted,
    textTransform: 'uppercase',
    letterSpacing: 1,
    marginBottom: 4,
  },
  blockName: {
    fontSize: 18,
    fontWeight: '600',
    color: c.text,
  },
  eventCard: {
    width: '100%',
    flexDirection: 'row',
    backgroundColor: c.surface,
    borderRadius: 12,
    padding: 16,
    marginBottom: 12,
    borderWidth: 1,
    borderColor: c.border,
  },
  eventIcon: {
    fontSize: 20,
    marginRight: 12,
    marginTop: 2,
  },
  eventTitle: {
    fontSize: 12,
    fontWeight: '600',
    color: c.muted,
    textTransform: 'uppercase',
    letterSpacing: 1,
    marginBottom: 4,
  },
  eventText: {
    fontSize: 15,
    color: c.text,
    lineHeight: 20,
  },
  eventTime: {
    fontSize: 12,
    color: c.muted,
    marginTop: 4,
  },
  connCard: {
    width: '100%',
    backgroundColor: c.surface,
    borderRadius: 12,
    padding: 16,
    marginBottom: 12,
    borderWidth: 1,
    borderColor: c.border,
    alignItems: 'center',
  },
  connLabel: {
    fontSize: 13,
    color: c.muted,
  },
  overlay: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: 'rgba(0,0,0,0.85)',
    padding: 24,
    paddingBottom: 40,
  },
  overlayCard: {
    backgroundColor: c.surface,
    borderRadius: 16,
    padding: 24,
    alignItems: 'center',
    borderWidth: 1,
    borderColor: c.borderStrong,
  },
  overlayDot: {
    width: 16,
    height: 16,
    borderRadius: 8,
    marginBottom: 12,
  },
  overlayTitle: {
    fontSize: 18,
    fontWeight: '600',
    color: c.text,
    marginBottom: 8,
  },
  overlaySub: {
    fontSize: 14,
    color: c.muted,
    textAlign: 'center',
    marginBottom: 24,
    lineHeight: 20,
  },
  overlayButtons: {
    flexDirection: 'row',
    gap: 12,
  },
  overlayBtn: {
    paddingVertical: 14,
    paddingHorizontal: 40,
    borderRadius: 12,
  },
  overlayBtnText: {
    fontSize: 16,
    fontWeight: '600',
  },
});