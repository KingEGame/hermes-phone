/**
 * «Настроить Mate» — the first-run wizard, three screens: what Mate does → the Android permissions → Mate's own consent.
 *
 * It writes the same switch as Settings → «Mate node» (`node.setEnabled`) plus the phone's consent per sensor
 * (`node.setLocalConsent`); the owner reaches it again from the panel's «Настроить Mate». All decisions (which button
 * a permission gets, what «Готово» stores) are the pure functions in `node/onboarding.ts`.
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, Pressable, ScrollView, StatusBar, StyleSheet, Switch, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useBridge } from '../bridge/BridgeProvider';
import type { ScreenProps } from '../navigation/types';
import { useNode } from '../node/NodeProvider';
import {
  ABOUT_ITEMS,
  CONSENT_FOOTNOTE,
  EMPTY_PERMISSIONS,
  STEP_TITLE,
  WIZARD_STEPS,
  consentDraft,
  consentOptions,
  consentSummary,
  finishPlan,
  nextStep,
  permissionRows,
  permissionsSummary,
  prevStep,
  stepIndex,
  toggleConsent,
  type PermissionRow,
  type PermissionStates,
  type SensorKey,
  type WizardStep,
} from '../node/onboarding';
import { checkAll, openAppSettings, openBatterySettings, requestPermission } from '../node/permissions.device';

// Same dark palette as the Mate panel (MateScreen): the wizard is part of Mate, not of the themed Settings.
const c = {
  bg: '#121212',
  surface: '#1e1e1e',
  surfaceMuted: '#2a2a2a',
  text: '#e1e3e6',
  muted: '#9aa0a6',
  border: '#333333',
  accent: '#4caf50',
  accentText: '#0b1f12',
  warn: '#f5b342',
};

const ACTION_LABEL: Record<Exclude<PermissionRow['action'], 'none'>, string> = {
  request: 'Разрешить',
  settings: 'Открыть настройки',
  battery: 'Открыть список',
};

export function MateSetupScreen({ navigation }: ScreenProps<'MateSetup'>) {
  const node = useNode();
  const bridge = useBridge();
  const [step, setStep] = useState<WizardStep>('about');
  const [perms, setPerms] = useState<PermissionStates>(EMPTY_PERMISSIONS);
  const [draft, setDraft] = useState(() => consentDraft(node.localConsent));
  const [draftLoaded, setDraftLoaded] = useState(false);
  const [saving, setSaving] = useState(false);
  const paired = !!bridge.activeHubKey;

  // The saved answers arrive after the node's flags are read: start the switches from them, once.
  useEffect(() => {
    if (node.ready && !draftLoaded) {
      setDraft(consentDraft(node.localConsent));
      setDraftLoaded(true);
    }
  }, [node.ready, node.localConsent, draftLoaded]);

  // What Android says now — and again whenever the owner comes back from a system page.
  const permsRef = useRef(perms);
  permsRef.current = perms;
  const refresh = useCallback(() => void checkAll(permsRef.current).then(setPerms), []);
  useEffect(() => {
    refresh();
    const sub = AppState.addEventListener('change', (st) => {
      if (st === 'active') refresh();
    });
    return () => sub.remove();
  }, [refresh]);

  const act = async (row: PermissionRow) => {
    if (row.action === 'request' && row.id !== 'battery') {
      const state = await requestPermission(row.id);
      setPerms((p) => ({ ...p, [row.id]: state }));
    } else if (row.action === 'settings') {
      await openAppSettings();
    } else if (row.action === 'battery') {
      // Android cannot tell whether the app is on the list: opening it is all the phone can do, the owner's word is the rest.
      if (await openBatterySettings()) setPerms((p) => ({ ...p, battery: 'granted' }));
    }
  };

  const flip = (sensor: SensorKey, on: boolean) => setDraft((d) => toggleConsent(d, sensor, on, perms));

  const finish = async () => {
    setSaving(true);
    try {
      const plan = finishPlan(draft, perms);
      await node.setLocalConsent('mic', plan.consent.mic);
      await node.setLocalConsent('camera', plan.consent.camera);
      await node.setOnboarded(plan.onboarded);
      if (plan.enable) await node.setEnabled(true);
      navigation.navigate('Mate');
    } finally {
      setSaving(false);
    }
  };

  const idx = stepIndex(step);
  const next = nextStep(step);
  const prev = prevStep(step);
  const options = consentOptions(draft, perms);
  const effective = { mic: options[0]!.on, camera: options[1]!.on };

  return (
    <SafeAreaView style={styles.root} testID="mate-setup">
      <StatusBar barStyle="light-content" backgroundColor={c.bg} />
      <View style={styles.head}>
        <Text style={styles.stepCount} testID="mate-setup-count">
          Шаг {idx + 1} из {WIZARD_STEPS.length}
        </Text>
        <View style={styles.dots}>
          {WIZARD_STEPS.map((s, i) => (
            <View key={s} style={[styles.dot, i <= idx && styles.dotOn]} />
          ))}
        </View>
        <Text style={styles.title}>{STEP_TITLE[step]}</Text>
      </View>

      <ScrollView style={{ flex: 1 }} contentContainerStyle={styles.body} testID={`mate-setup-step-${step}`}>
        {step === 'about'
          ? ABOUT_ITEMS.map((i) => (
              <View key={i.id} style={styles.card} testID={`about-${i.id}`}>
                <Text style={styles.cardTitle}>{i.title}</Text>
                <Text style={styles.cardText}>{i.text}</Text>
              </View>
            ))
          : null}

        {step === 'permissions' ? (
          <>
            <Text style={styles.lead}>
              Android спросит каждое разрешение отдельно. Всё необязательно: без камеры Mate просто не увидит тебя. Сейчас: {permissionsSummary(perms)}.
            </Text>
            {permissionRows(perms).map((r) => (
              <View key={r.id} style={styles.card} testID={`perm-${r.id}`}>
                <View style={styles.rowTop}>
                  <Text style={[styles.cardTitle, { flex: 1 }]}>{r.label}</Text>
                  <Text style={[styles.value, r.done && { color: c.accent }, r.state === 'blocked' && { color: c.warn }]} testID={`perm-${r.id}-value`}>
                    {r.value}
                  </Text>
                </View>
                <Text style={styles.cardText}>{r.why}</Text>
                {r.action !== 'none' ? (
                  <Pressable style={styles.btnSecondary} onPress={() => void act(r)} testID={`perm-${r.id}-action`}>
                    <Text style={styles.btnSecondaryText}>{r.id === 'battery' && r.done ? 'Открыть ещё раз' : ACTION_LABEL[r.action]}</Text>
                  </Pressable>
                ) : null}
              </View>
            ))}
          </>
        ) : null}

        {step === 'consent' ? (
          <>
            <Text style={styles.lead}>Что Mate можно делать на этом телефоне. По умолчанию всё выключено: включай только то, что нужно.</Text>
            {options.map((o) => (
              <View key={o.sensor} style={styles.card} testID={`consent-${o.sensor}`}>
                <View style={styles.rowTop}>
                  <Text style={[styles.cardTitle, { flex: 1 }]}>{o.title}</Text>
                  <Switch value={o.on} disabled={!o.available} onValueChange={(on) => flip(o.sensor, on)} testID={`consent-${o.sensor}-switch`} />
                </View>
                <Text style={styles.cardText}>{o.text}</Text>
                {o.hint ? (
                  <Text style={[styles.cardText, { color: c.warn }]} testID={`consent-${o.sensor}-hint`}>
                    {o.hint}
                  </Text>
                ) : null}
              </View>
            ))}
            <Text style={styles.footnote}>{CONSENT_FOOTNOTE}</Text>
            <Text style={styles.summary} testID="consent-summary">
              {consentSummary(effective)}
            </Text>
            {!paired ? (
              <Text style={[styles.footnote, { color: c.warn }]} testID="mate-setup-unpaired">
                Телефон ещё не связан с ПК — Mate включится после привязки (Настройки → Pair).
              </Text>
            ) : null}
          </>
        ) : null}
      </ScrollView>

      <View style={styles.foot}>
        {prev ? (
          <Pressable style={[styles.btnSecondary, { flex: 1 }]} onPress={() => setStep(prev)} testID="mate-setup-back">
            <Text style={styles.btnSecondaryText}>Назад</Text>
          </Pressable>
        ) : (
          <Pressable style={[styles.btnSecondary, { flex: 1 }]} onPress={() => navigation.goBack()} testID="mate-setup-cancel">
            <Text style={styles.btnSecondaryText}>Не сейчас</Text>
          </Pressable>
        )}
        {next ? (
          <Pressable style={[styles.btnPrimary, { flex: 2 }]} onPress={() => setStep(next)} testID="mate-setup-next">
            <Text style={styles.btnPrimaryText}>Далее</Text>
          </Pressable>
        ) : (
          <Pressable
            style={[styles.btnPrimary, { flex: 2 }, (!paired || saving) && { opacity: 0.4 }]}
            onPress={() => void finish()}
            disabled={!paired || saving}
            testID="mate-setup-finish"
          >
            <Text style={styles.btnPrimaryText}>{saving ? 'Сохраняю…' : 'Готово — включить Mate'}</Text>
          </Pressable>
        )}
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: c.bg },
  head: { paddingHorizontal: 24, paddingTop: 16, gap: 8 },
  stepCount: { fontSize: 12, color: c.muted, textTransform: 'uppercase', letterSpacing: 1, fontWeight: '600' },
  dots: { flexDirection: 'row', gap: 6 },
  dot: { flex: 1, height: 4, borderRadius: 2, backgroundColor: c.border },
  dotOn: { backgroundColor: c.accent },
  title: { fontSize: 26, fontWeight: '600', color: c.text, marginTop: 4 },
  body: { padding: 24, gap: 12 },
  lead: { fontSize: 15, color: c.muted, lineHeight: 22 },
  card: { backgroundColor: c.surface, borderRadius: 12, borderWidth: 1, borderColor: c.border, padding: 16, gap: 8 },
  rowTop: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  cardTitle: { fontSize: 16, fontWeight: '600', color: c.text },
  cardText: { fontSize: 14, color: c.muted, lineHeight: 20 },
  value: { fontSize: 13, color: c.muted },
  footnote: { fontSize: 12, color: c.muted, lineHeight: 18 },
  summary: { fontSize: 15, color: c.text, fontWeight: '600' },
  foot: { flexDirection: 'row', gap: 12, paddingHorizontal: 24, paddingVertical: 16, borderTopWidth: 1, borderTopColor: c.border },
  btnPrimary: { minHeight: 52, borderRadius: 12, backgroundColor: c.accent, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 12 },
  btnPrimaryText: { fontSize: 16, fontWeight: '700', color: c.accentText },
  btnSecondary: { minHeight: 48, borderRadius: 12, backgroundColor: c.surfaceMuted, borderWidth: 1, borderColor: c.border, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 12 },
  btnSecondaryText: { fontSize: 15, fontWeight: '600', color: c.text },
});
