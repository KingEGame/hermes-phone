/**
 * «Разговор на телефоне» — the card of the Mate panel for MATE-L1: the switch, the model (download from the PC, state),
 * a field to say something to the phone's own Mate (typed or dictated) and what it decided. No decision is made here;
 * `useMateBrain` and the pure modules next to it do the work.
 */
import React, { useEffect, useRef, useState } from 'react';
import { Pressable, StyleSheet, Switch, Text, TextInput, View } from 'react-native';
import { HermesSpeech } from '../../modules/hermes-speech';
import { requestRecordingPermission } from '../audio/recording';
import { currentSttLanguageTag } from '../speech/language';
import { useMateBrain } from './MateBrainProvider';
import { statusLine } from './models';

const c = { surface: '#1e1e1e', border: '#333333', text: '#e1e3e6', muted: '#9aa0a6', accent: '#1e6b4a', warn: '#f5b342', input: '#111111' };

const ENGINE_LABEL = { unloaded: 'модель не в памяти', loading: 'загружается…', ready: 'думает на телефоне', error: 'ошибка модели' } as const;
const ROUTE_LABEL = { reply: 'ответил сам', pc_task: 'задача для ПК', pc_tool: 'инструмент ПК', remember: 'запомнить' } as const;
const OUTCOME_LABEL = { none: '', sent: ' · ушло на ПК', queued: ' · ждёт связи', duplicate: ' · уже в очереди', rejected: ' · ПК не принял' } as const;

export function MateBrainCard() {
  const brain = useMateBrain();
  const [draft, setDraft] = useState('');
  const [listening, setListening] = useState(false);
  const sayRef = useRef(brain.say);
  sayRef.current = brain.say;

  useEffect(() => {
    const offs = [
      HermesSpeech.on('onResult', (b) => {
        setListening(false);
        const text = String(b.text ?? '').trim();
        if (text) void sayRef.current(text);
      }),
      HermesSpeech.on('onError', () => setListening(false)),
      HermesSpeech.on('onEnd', () => setListening(false)),
    ];
    return () => {
      offs.forEach((off) => off?.());
      HermesSpeech.cancel();
    };
  }, []);

  const ready = brain.model.kind === 'ready';
  const canTalk = brain.enabled && ready && brain.engine === 'ready' && !brain.busy;
  const turn = brain.lastTurn;

  const send = () => {
    const text = draft.trim();
    if (!text || !canTalk) return;
    setDraft('');
    void brain.say(text);
  };

  const toggleMic = async () => {
    if (listening) {
      HermesSpeech.stop();
      return;
    }
    if (!canTalk || !(await requestRecordingPermission())) return;
    if (HermesSpeech.start(currentSttLanguageTag())) setListening(true);
  };

  return (
    <View style={styles.card} testID="mate-brain-card">
      <View style={styles.head}>
        <View style={styles.headText}>
          <Text style={styles.title}>Разговор на телефоне</Text>
          <Text style={styles.sub}>Mate отвечает сам, без ПК. Работу, доску и инструменты отдаёт ПК — текстом.</Text>
        </View>
        <Switch
          value={brain.enabled}
          disabled={!brain.ready || !ready}
          onValueChange={(v) => void brain.setEnabled(v)}
          trackColor={{ false: '#3a3a3a', true: c.accent }}
          testID="mate-brain-switch"
        />
      </View>

      <Text style={styles.line} testID="mate-brain-model">
        {statusLine(brain.model)}
      </Text>
      <Text style={styles.meta} testID="mate-brain-state">
        {ENGINE_LABEL[brain.engine]} · ПК {brain.online ? 'на связи' : 'недоступен'} · в очереди {brain.queued} · фактов о вас {brain.factsCount}
      </Text>

      <View style={styles.row}>
        {brain.model.kind === 'downloading' ? (
          <Btn label="Отменить скачивание" onPress={brain.cancelDownload} testID="mate-brain-cancel" />
        ) : (
          <>
            <Btn label="Список моделей с ПК" onPress={() => void brain.refreshModels()} testID="mate-brain-refresh" />
            {brain.model.kind === 'offered' ? <Btn label="Скачать с ПК" onPress={brain.download} testID="mate-brain-download" primary /> : null}
            {ready ? <Btn label="Удалить модель" onPress={() => void brain.deleteModel()} testID="mate-brain-delete" /> : null}
          </>
        )}
      </View>

      {brain.enabled && ready ? (
        <View style={styles.talk}>
          <View style={styles.inputRow}>
            <TextInput
              style={styles.input}
              value={draft}
              onChangeText={setDraft}
              onSubmitEditing={send}
              placeholder={canTalk ? 'Скажите Mate что-нибудь…' : brain.engine === 'loading' ? 'Модель загружается…' : 'Mate думает…'}
              placeholderTextColor={c.muted}
              editable={canTalk}
              returnKeyType="send"
              testID="mate-brain-input"
            />
            <Pressable onPress={() => void toggleMic()} style={[styles.mic, listening && styles.micOn]} disabled={!canTalk && !listening} testID="mate-brain-mic">
              <Text style={styles.micLabel}>{listening ? '■' : '🎙'}</Text>
            </Pressable>
          </View>
          {turn ? (
            <View style={styles.turn} testID="mate-brain-turn">
              <Text style={styles.spoken}>{turn.spoken || '…'}</Text>
              <Text style={styles.meta}>
                {turn.route ? ROUTE_LABEL[turn.route.route] : 'без ответа'}
                {OUTCOME_LABEL[turn.outcome]}
                {turn.ms ? ` · ${(turn.ms / 1000).toFixed(1)} с` : ''}
                {turn.cachedTokens != null && turn.promptTokens != null ? ` · кэш ${turn.cachedTokens}/${turn.promptTokens}` : ''}
              </Text>
            </View>
          ) : null}
        </View>
      ) : null}

      {brain.error ? (
        <Text style={styles.error} testID="mate-brain-error">
          {brain.error}
        </Text>
      ) : null}
    </View>
  );
}

function Btn({ label, onPress, testID, primary }: { label: string; onPress: () => void; testID: string; primary?: boolean }) {
  return (
    <Pressable onPress={onPress} style={[styles.btn, primary && styles.btnPrimary]} testID={testID}>
      <Text style={styles.btnLabel}>{label}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  card: { width: '100%', backgroundColor: c.surface, borderRadius: 12, borderWidth: 1, borderColor: c.border, padding: 16, marginTop: 12 },
  head: { flexDirection: 'row', alignItems: 'center' },
  headText: { flex: 1, paddingRight: 12 },
  title: { color: c.text, fontSize: 16, fontWeight: '700' },
  sub: { color: c.muted, fontSize: 12, marginTop: 4 },
  line: { color: c.text, fontSize: 13, marginTop: 12 },
  meta: { color: c.muted, fontSize: 12, marginTop: 4 },
  row: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 10 },
  btn: { borderWidth: 1, borderColor: c.border, borderRadius: 8, paddingVertical: 8, paddingHorizontal: 12 },
  btnPrimary: { backgroundColor: c.accent, borderColor: c.accent },
  btnLabel: { color: c.text, fontSize: 13, fontWeight: '600' },
  talk: { marginTop: 12 },
  inputRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  input: { flex: 1, backgroundColor: c.input, borderRadius: 8, borderWidth: 1, borderColor: c.border, color: c.text, paddingHorizontal: 12, paddingVertical: 8, fontSize: 14 },
  mic: { width: 44, height: 44, borderRadius: 22, borderWidth: 1, borderColor: c.border, alignItems: 'center', justifyContent: 'center' },
  micOn: { backgroundColor: c.accent, borderColor: c.accent },
  micLabel: { color: c.text, fontSize: 18 },
  turn: { marginTop: 10 },
  spoken: { color: c.text, fontSize: 14 },
  error: { color: c.warn, fontSize: 12, marginTop: 10 },
});
