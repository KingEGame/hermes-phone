/**
 * The device bindings of the agent's phone tools (MATE-A3): what each `PhoneToolDeps` call does on a real phone.
 * Not unit-tested (native), kept thin — every decision lives in `runner.ts`.
 */
import { AppState, Linking, PermissionsAndroid, Platform } from 'react-native';
import { HermesBackground, type PhoneToolNativeEvent } from '../../modules/hermes-background';
import { PHONE_TOOL_NAMES, type PhoneToolName } from './protocol';
import type { LocateOutcome, PhoneToolDeps, SpeakOutcome } from './runner';
import type { PromptStore } from './prompts';

let nextId = 0;

/** Wait for the native result of one call (matched by id), or give up. */
function waitNative<T extends PhoneToolNativeEvent['kind']>(
  id: string,
  kind: T,
  start: () => boolean,
  timeoutMs: number,
): Promise<Extract<PhoneToolNativeEvent, { kind: T }> | 'timeout' | 'unavailable'> {
  return new Promise((resolve) => {
    let off: (() => void) | undefined;
    const timer = setTimeout(() => {
      off?.();
      resolve('timeout');
    }, timeoutMs);
    off = HermesBackground.onPhoneTool((e) => {
      if (e.id !== id || e.kind !== kind) return;
      clearTimeout(timer);
      off?.();
      resolve(e as Extract<PhoneToolNativeEvent, { kind: T }>);
    });
    if (!off || !start()) {
      clearTimeout(timer);
      off?.();
      resolve('unavailable');
    }
  });
}

/** What THIS build can do: JS-only tools always, the native ones only when the APK has them. */
export function availableTools(): Set<PhoneToolName> {
  const out = new Set<PhoneToolName>(PHONE_TOOL_NAMES);
  if (Platform.OS !== 'android') return new Set(['open_url', 'ask']);
  if (!HermesBackground.available) return new Set(['ask', 'open_url']);
  if (!HermesBackground.phoneTimerAvailable) out.delete('timer');
  if (!HermesBackground.phoneSpeakAvailable) out.delete('speak');
  if (!HermesBackground.phoneLocationAvailable) out.delete('location');
  if (!HermesBackground.phoneAlarmAvailable) out.delete('alarm');
  if (!HermesBackground.phoneCalendarAvailable) out.delete('event');
  return out;
}

export function deviceDeps(prompts: PromptStore, enabled: () => boolean, sensorGate: PhoneToolDeps['sensorGate']): PhoneToolDeps {
  return {
    enabled,
    sensorGate,
    appActive: () => AppState.currentState === 'active',
    now: () => Date.now(),
    available: availableTools,
    notify: (key, title, text, urgent) => {
      if (!HermesBackground.available) return false;
      HermesBackground.nodeNotify(key, title, text, [], urgent, 6 * 3600_000);
      return true;
    },
    prompt: (spec) => prompts.open(spec),
    async speak(text, language, ttlMs): Promise<SpeakOutcome> {
      const id = `s${++nextId}`;
      const r = await waitNative(id, 'speak', () => HermesBackground.phoneSpeak(id, text, language), ttlMs);
      if (r === 'timeout' || r === 'unavailable') return { state: r };
      return r.state === 'done' ? { state: 'done' } : { state: r.state, error: r.error };
    },
    setTimer: (seconds, label) => HermesBackground.phoneTimer(seconds, label),
    setAlarm: (hour, minute, label) => HermesBackground.phoneAlarm(hour, minute, label),
    openCalendarEvent: (title, startMs, endMs, location, description) => HermesBackground.phoneCalendarEvent(title, startMs, endMs, location, description),
    openUrl: (url) => Linking.openURL(url).then(() => true, () => false),
    async locate(ttlMs): Promise<LocateOutcome> {
      // The owner already said yes to THIS request; Android's own permission is the second, one-time gate.
      const granted = await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.ACCESS_COARSE_LOCATION).catch(() => 'denied');
      if (granted !== PermissionsAndroid.RESULTS.GRANTED) return { state: 'denied', error: 'permission' };
      const id = `l${++nextId}`;
      const r = await waitNative(id, 'location', () => HermesBackground.phoneLocation(id), ttlMs);
      if (r === 'timeout' || r === 'unavailable') return { state: r };
      if (r.state === 'done' && typeof r.latitude === 'number' && typeof r.longitude === 'number') {
        return { state: 'done', latitude: r.latitude, longitude: r.longitude, accuracyM: r.accuracy_m ?? null, atMs: r.at ?? Date.now() };
      }
      return { state: r.state === 'done' ? 'failed' : r.state, error: r.error };
    },
  };
}
