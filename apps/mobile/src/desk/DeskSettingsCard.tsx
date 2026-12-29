/**
 * Settings → «Рабочий стол» (desk mode, MP-N5): the switch, a shortcut to the face, and the one-time steps the
 * phone itself cannot do: allow background running, and make this app the home app so it opens after unlock.
 */
import React from 'react';
import { Linking, Platform, Pressable, StyleSheet, Switch, Text, View } from 'react-native';
import { useDeskEnabled } from './deskPrefs';
import { radii, spacing, type, weight, useThemedStyles, type Palette } from '../theme';

export const BATTERY_SETTINGS_ACTION = 'android.settings.IGNORE_BATTERY_OPTIMIZATION_SETTINGS';

/** Opens the system's battery-optimisation list, where the owner exempts the app. False off Android or on failure. */
export async function openBatterySettings(): Promise<boolean> {
  if (Platform.OS !== 'android') return false;
  try {
    await Linking.sendIntent(BATTERY_SETTINGS_ACTION);
    return true;
  } catch {
    return false;
  }
}

export function DeskSettingsCard({ onOpen }: { onOpen: () => void }) {
  const styles = useThemedStyles(makeStyles);
  const desk = useDeskEnabled();
  return (
    <>
      <Text style={styles.section}>Desk mode</Text>
      <View style={styles.card} testID="desk-card">
        <View style={styles.row}>
          <Text style={[styles.label, { flex: 1 }]}>Face on the desk</Text>
          <Switch
            value={desk.enabled}
            disabled={!desk.ready}
            onValueChange={(on) => {
              void desk.setEnabled(on).then(() => {
                if (on) onOpen();
              });
            }}
            testID="desk-switch"
          />
        </View>
        <Text style={styles.note}>
          The app opens on Mate’s face, full screen, and keeps the screen on while the phone charges. At night (quiet
          hours) the screen goes black; it wakes on a touch or a question from the PC. It dims when the phone runs warm.
        </Text>
        <Text style={styles.note}>
          After a restart, the face comes back once the phone is unlocked, if this app is the home app. Choose it once
          in the system’s home-app picker (press Home and pick “Hermes Phone”, “Always”).
        </Text>
        <Pressable style={styles.button} onPress={onOpen} testID="desk-open">
          <Text style={styles.buttonText}>Show the face now</Text>
        </Pressable>
        {Platform.OS === 'android' ? (
          <Pressable style={styles.button} onPress={() => void openBatterySettings()} testID="desk-battery">
            <Text style={styles.buttonText}>Allow background running</Text>
          </Pressable>
        ) : null}
        {Platform.OS === 'android' ? (
          <Text style={styles.note}>
            Keeps the connection to the PC alive while the screen is off. Pick “Hermes Phone” and choose “Don’t optimize”.
          </Text>
        ) : null}
      </View>
    </>
  );
}

const makeStyles = (colors: Palette) => StyleSheet.create({
  section: { fontSize: type.section, color: colors.muted, fontWeight: weight.semibold, marginTop: spacing.md, textTransform: 'uppercase' },
  card: { backgroundColor: colors.surface, borderRadius: radii.md, padding: spacing.md, gap: spacing.sm },
  row: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: spacing.md },
  label: { fontSize: type.body, color: colors.text },
  note: { fontSize: type.meta, color: colors.muted, lineHeight: 18 },
  button: { minHeight: 44, borderRadius: radii.pill, borderWidth: 1, borderColor: colors.border, alignItems: 'center', justifyContent: 'center' },
  buttonText: { fontSize: type.body, color: colors.accent, fontWeight: weight.semibold },
});
