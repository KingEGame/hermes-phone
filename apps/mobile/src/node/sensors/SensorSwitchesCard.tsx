/**
 * «Датчики телефона» — the six switches of MATE-A4 on the Mate panel. Each is the owner's own consent for ONE sensor
 * (off until switched on, off again on «Пауза»), says in a line what it does and what the PC gets, and — for the two that
 * Android grants on its own settings page — offers the button that opens it. No decision is made here (`gate.ts`,
 * `rows.ts`); this draws the switches and stores the flags.
 */
import React from 'react';
import { Pressable, StyleSheet, Switch, Text, View } from 'react-native';
import { SENSOR_IDS, SENSOR_LABEL, SENSOR_WHY, type SensorId } from './gate';
import { openSensorAccessPage, sensorsPresent } from './device';
import { liveSensors } from './live';
import { useSensors } from './useSensors';

const c = { surface: '#1e1e1e', border: '#333333', text: '#e1e3e6', muted: '#9aa0a6', accent: '#1e6b4a', warn: '#f5b342' };

export function SensorSwitchesCard() {
  const { consent, views } = useSensors();
  return (
    <View style={styles.card} testID="mate-sensor-switches">
      <Text style={styles.title}>Датчики телефона</Text>
      <Text style={styles.sub}>Каждый включается отдельно и только вами. «Пауза» отключает все сразу.</Text>
      {SENSOR_IDS.map((id) => {
        const present = sensorsPresent[id];
        const on = consent?.[id] === true;
        const needsPage = id === 'notifications' || id === 'usage';
        const missingAccess = needsPage && on && views[id].state === 'permission';
        return (
          <View key={id} style={styles.row} testID={`mate-switch-${id}`}>
            <View style={styles.rowText}>
              <Text style={styles.label}>{SENSOR_LABEL[id]}</Text>
              <Text style={styles.why}>{present ? SENSOR_WHY[id] : 'Этой сборке приложения не хватает нативной части — обновите приложение.'}</Text>
              {missingAccess ? (
                <Pressable onPress={() => openSensorAccessPage(id)} style={styles.access} testID={`mate-access-${id}`}>
                  <Text style={styles.accessLabel}>Открыть настройки Android и выдать доступ</Text>
                </Pressable>
              ) : null}
            </View>
            <Switch
              value={on}
              // Not read yet = nothing can be switched (the flag could not be saved over an unknown one).
              disabled={!present || consent === null}
              onValueChange={(v) => {
                void liveSensors.setConsent(id as SensorId, v);
                // The two system accesses: switching on without the grant takes the owner straight to Android's page.
                if (v && needsPage && views[id].state === 'permission') openSensorAccessPage(id);
              }}
              trackColor={{ false: '#3a3a3a', true: c.accent }}
              testID={`mate-switch-toggle-${id}`}
            />
          </View>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  card: { width: '100%', backgroundColor: c.surface, borderRadius: 12, borderWidth: 1, borderColor: c.border, padding: 16, marginTop: 12 },
  title: { color: c.text, fontSize: 16, fontWeight: '700' },
  sub: { color: c.muted, fontSize: 12, marginTop: 4, marginBottom: 8 },
  row: { flexDirection: 'row', alignItems: 'center', paddingVertical: 10, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: c.border },
  rowText: { flex: 1, paddingRight: 12 },
  label: { color: c.text, fontSize: 14, fontWeight: '600' },
  why: { color: c.muted, fontSize: 12, marginTop: 2 },
  access: { marginTop: 6 },
  accessLabel: { color: c.warn, fontSize: 12, fontWeight: '600' },
});
