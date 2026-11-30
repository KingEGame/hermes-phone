/**
 * Settings → «Агент и телефон» (MATE-A3): the owner's switch for the PC agent's phone tools. A card of its own so the
 * Settings screen only gains one line.
 */
import React, { useSyncExternalStore } from 'react';
import { StyleSheet, Switch, Text, View } from 'react-native';
import { livePhoneTools } from './live';
import { radii, spacing, type, weight, useThemedStyles, type Palette } from '../theme';

export function PhoneToolsCard() {
  const styles = useThemedStyles(makeStyles);
  const on = useSyncExternalStore(livePhoneTools.subscribe, livePhoneTools.isEnabled);
  return (
    <>
      <Text style={styles.section}>Агент и телефон</Text>
      <View style={styles.card} testID="phone-tools-card">
        <View style={styles.row}>
          <Text style={[styles.label, { flex: 1 }]}>Агент ПК может пользоваться телефоном</Text>
          <Switch value={on} onValueChange={(v) => void livePhoneTools.setEnabled(v)} testID="phone-tools-switch" />
        </View>
        <Text style={styles.note}>
          Уведомление, вопрос с кнопками, озвучка, таймер. Местоположение и открытие ссылки агент получает только после
          вашего нажатия «Разрешить» на этом экране — каждый раз. Выключено: агент получает отказ и больше не пробует.
        </Text>
      </View>
    </>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    section: { fontSize: type.meta, color: colors.muted, fontWeight: weight.semibold, marginTop: spacing.md, marginBottom: spacing.xs },
    card: { backgroundColor: colors.surface, borderRadius: radii.md, padding: spacing.md, gap: spacing.xs, borderWidth: 1, borderColor: colors.border },
    row: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
    label: { fontSize: type.body, color: colors.text },
    note: { fontSize: type.meta, color: colors.muted, lineHeight: 18 },
  });
