/**
 * Settings → "Mate node": the switch, the node's name, the link state (connected / PC offline / re-pair) and
 * the last status the phone sent. The token is never shown or asked for: it comes from the pairing store.
 */
import React, { useEffect, useState } from 'react';
import { Pressable, StyleSheet, Switch, Text, TextInput, View } from 'react-native';
import { useBridge } from '../bridge/BridgeProvider';
import { FacePreviewButton } from '../face/FacePreview';
import { useNode } from './NodeProvider';
import { STATE_LABEL, stateHint, statusSummary } from './view';
import { radii, spacing, type, weight, usePalette, useThemedStyles, type Palette } from '../theme';

export function NodeSettingsCard() {
  const styles = useThemedStyles(makeStyles);
  const colors = usePalette();
  const node = useNode();
  const bridge = useBridge();
  const [name, setName] = useState(node.nodeId);
  const [badName, setBadName] = useState(false);
  const [host, setHost] = useState(node.nodeHost ?? '');
  const [badHost, setBadHost] = useState(false);
  const [, tick] = useState(0);

  useEffect(() => setName(node.nodeId), [node.nodeId]);
  useEffect(() => setHost((node.nodeHost ?? '').replace(/^https:\/\//, '')), [node.nodeHost]);
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 5000); // keeps "12 s ago" honest
    return () => clearInterval(t);
  }, []);

  const hint = stateHint(node.state, node.link);
  const canRetry = node.enabled && (node.state === 'repair' || node.state === 'offline' || node.state === 'disabled');

  const commitName = async () => {
    if (name.trim().toLowerCase() === node.nodeId) {
      setBadName(false);
      return;
    }
    const ok = await node.setNodeId(name);
    setBadName(!ok);
    if (!ok) setName(node.nodeId);
  };

  const commitHost = async () => {
    const ok = await node.setNodeHost(host);
    setBadHost(!ok);
    if (!ok) setHost((node.nodeHost ?? '').replace(/^https:\/\//, ''));
  };

  return (
    <>
      <Text style={styles.section}>Mate node</Text>
      <View style={styles.card} testID="node-card">
        <View style={styles.row}>
          <Text style={[styles.label, { flex: 1 }]}>Show Mate on this phone</Text>
          <Switch
            value={node.enabled}
            onValueChange={(on) => void node.setEnabled(on)}
            disabled={!node.ready || !bridge.activeHubKey}
            testID="node-switch"
          />
        </View>
        <Text style={styles.note}>
          A second, encrypted connection to your PC (port 8098): Mate’s face, her messages with answer buttons, and this
          phone’s battery and network. The microphone and the camera are switched on separately, in «Настроить Mate» on the Mate panel.
        </Text>

        <View style={styles.row}>
          <Text style={styles.muted}>Node name</Text>
          <TextInput
            style={[styles.input, badName && styles.inputBad]}
            value={name}
            onChangeText={setName}
            onBlur={() => void commitName()}
            onSubmitEditing={() => void commitName()}
            autoCapitalize="none"
            autoCorrect={false}
            maxLength={32}
            testID="node-name"
          />
        </View>
        {badName ? <Text style={styles.error}>Use 1–32 letters, digits, “_” or “-”.</Text> : null}
        <Text style={styles.note}>Must match the name under <Text style={styles.mono}>nodes:</Text> in the PC’s config.yaml.</Text>

        <View style={styles.row}>
          <Text style={styles.muted}>Mate host</Text>
          <TextInput
            style={[styles.input, badHost && styles.inputBad]}
            value={host}
            onChangeText={setHost}
            onBlur={() => void commitHost()}
            onSubmitEditing={() => void commitHost()}
            autoCapitalize="none"
            autoCorrect={false}
            placeholder="follows the PC"
            testID="node-host"
          />
        </View>
        {badHost ? <Text style={styles.error}>Use a host name or an IP address.</Text> : null}
        <Text style={styles.note}>
          Leave empty while Mate runs on the PC. Set it (for example <Text style={styles.mono}>node2.tail246b3f.ts.net</Text>) when Mate
          runs on another machine; chat with Hermes stays on the PC.
        </Text>

        <View style={styles.row}>
          <Text style={styles.muted}>State</Text>
          <Text style={[styles.value, node.state === 'connected' && { color: colors.healthy }, (node.state === 'repair' || node.state === 'incompatible') && { color: colors.danger }]} testID="node-state">
            {STATE_LABEL[node.state]}
          </Text>
        </View>
        {hint ? <Text style={styles.note}>{hint}</Text> : null}
        <View style={styles.row}>
          <Text style={styles.muted}>Last status</Text>
          <Text style={styles.value} numberOfLines={2} testID="node-last-status">
            {node.lastStatus ? statusSummary(node.lastStatus.payload, Date.now() - node.lastStatus.at) : node.enabled ? 'none yet' : '—'}
          </Text>
        </View>
        {node.link && node.link.kind === 'live' ? (
          <View style={styles.row}>
            <Text style={styles.muted}>Link</Text>
            <Text style={styles.value}>
              {node.link.rttMs != null ? `${Math.round(node.link.rttMs)} ms` : '—'} · config v{node.link.configVersion}
            </Text>
          </View>
        ) : null}
        {canRetry ? (
          <Pressable style={styles.button} onPress={node.retry} testID="node-retry">
            <Text style={styles.buttonText}>Try again now</Text>
          </Pressable>
        ) : null}
        <FacePreviewButton />
      </View>
    </>
  );
}

const makeStyles = (colors: Palette) => StyleSheet.create({
  section: { fontSize: type.section, color: colors.muted, fontWeight: weight.semibold, marginTop: spacing.md, textTransform: 'uppercase' },
  card: { backgroundColor: colors.surface, borderRadius: radii.md, padding: spacing.md, gap: spacing.sm },
  row: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: spacing.md },
  label: { fontSize: type.body, color: colors.text },
  muted: { fontSize: type.body, color: colors.muted },
  value: { flexShrink: 1, fontSize: type.body, color: colors.text, textAlign: 'right' },
  note: { fontSize: type.meta, color: colors.muted, lineHeight: 18 },
  mono: { fontFamily: 'monospace' },
  error: { color: colors.dangerText, fontSize: type.meta, lineHeight: 18 },
  input: {
    minWidth: 140,
    backgroundColor: colors.surfaceMuted,
    borderRadius: radii.sm,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs,
    fontSize: type.body,
    color: colors.text,
    textAlign: 'right',
  },
  inputBad: { borderWidth: 1, borderColor: colors.danger },
  button: { minHeight: 44, borderRadius: radii.pill, borderWidth: 1, borderColor: colors.border, alignItems: 'center', justifyContent: 'center' },
  buttonText: { fontSize: type.body, color: colors.accent, fontWeight: weight.semibold },
});
