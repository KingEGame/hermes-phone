import React from 'react';
import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { Check, Monitor, Plus, Settings, X } from 'lucide-react-native';
import type { HubRecord } from '../bridge/pairing';
import { radii, spacing, type, weight, usePalette, useThemedStyles, type Palette } from '../theme';

interface Props {
  visible: boolean;
  hubs: HubRecord[];
  activeKey: string | null;
  onPick: (key: string) => void;
  onPair: () => void;
  onManage: () => void;
  onClose: () => void;
}

export function hubName(h: HubRecord): string {
  return h.pcName?.trim() || 'Hermes PC';
}

/**
 * The hub switcher: one tap moves the whole app (sessions, socket, background service) to another PC.
 * Rename/disconnect live in Settings → Computers; this sheet stays a picker.
 */
export function HubSwitcher({ visible, hubs, activeKey, onPick, onPair, onManage, onClose }: Props) {
  const styles = useThemedStyles(makeStyles);
  const colors = usePalette();
  return (
    <Modal visible={visible} animationType="slide" transparent onRequestClose={onClose}>
      <Pressable style={styles.backdrop} onPress={onClose}>
        <Pressable style={styles.sheet} onPress={() => undefined}>
          <View style={styles.head}>
            <Text style={styles.title}>Computers</Text>
            <Pressable onPress={onClose} hitSlop={8} accessibilityLabel="Close" testID="hub-close">
              <X size={20} color={colors.muted} />
            </Pressable>
          </View>
          <Text style={styles.sub}>
            Switching changes the chats, the live connection and the background service. History stays on each PC.
          </Text>

          <ScrollView style={styles.list} keyboardShouldPersistTaps="handled">
            {hubs.map((h) => {
              const on = h.key === activeKey;
              return (
                <Pressable
                  key={h.key}
                  onPress={() => onPick(h.key)}
                  style={({ pressed }) => [styles.row, pressed && { backgroundColor: colors.surfaceMuted }]}
                  testID={`hub-${h.key}`}
                >
                  <Monitor size={18} color={on ? colors.accent : colors.muted} />
                  <View style={{ flex: 1 }}>
                    <Text style={[styles.name, on && styles.nameOn]} numberOfLines={1}>
                      {hubName(h)}
                    </Text>
                    <Text style={styles.url} numberOfLines={1}>
                      {h.baseUrl}
                    </Text>
                  </View>
                  {on ? <Check size={18} color={colors.accent} /> : null}
                </Pressable>
              );
            })}
            {hubs.length === 0 ? <Text style={styles.empty}>Not paired with a PC yet.</Text> : null}
          </ScrollView>

          <Pressable style={styles.action} onPress={onPair} testID="hub-pair-another">
            <Plus size={18} color={colors.accent} />
            <Text style={styles.actionText}>Pair another PC</Text>
          </Pressable>
          <Pressable style={styles.action} onPress={onManage} testID="hub-manage">
            <Settings size={18} color={colors.muted} />
            <Text style={[styles.actionText, { color: colors.muted }]}>Manage computers</Text>
          </Pressable>
        </Pressable>
      </Pressable>
    </Modal>
  );
}

const makeStyles = (colors: Palette) => StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.32)', justifyContent: 'flex-end' },
  sheet: {
    backgroundColor: colors.surface,
    borderTopLeftRadius: radii.lg,
    borderTopRightRadius: radii.lg,
    padding: spacing.md,
    gap: spacing.xs,
  },
  head: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  title: { fontSize: type.sub, fontWeight: weight.semibold, color: colors.text },
  sub: { fontSize: type.meta, color: colors.muted, lineHeight: 18, paddingBottom: spacing.xxs },
  list: { maxHeight: 320 },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingVertical: 10,
    paddingHorizontal: spacing.xxs,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.border,
  },
  name: { fontSize: type.body, color: colors.text, fontWeight: weight.semibold },
  nameOn: { color: colors.accent },
  url: { fontSize: 12, color: colors.muted },
  empty: { padding: spacing.md, color: colors.muted, fontSize: type.meta, textAlign: 'center' },
  action: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    minHeight: 44,
  },
  actionText: { fontSize: type.body, color: colors.accent, fontWeight: weight.semibold },
});
