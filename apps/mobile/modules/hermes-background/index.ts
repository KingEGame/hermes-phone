import { requireOptionalNativeModule } from 'expo';

interface NativeHermesBackground {
  configure(urls: string[], token: string, pcName: string, certFingerprint: string): void;
  stop(): void;
  setForeground(foreground: boolean): void;
  setPrivacy(notifyPreview: boolean, lockOpen: boolean, lockSend: boolean): void;
  isRunning(): boolean;
  openSocket(url: string): number;
  sendSocket(id: number, text: string): void;
  closeSocket(id: number): void;
  /** Mate node (optional: an older native build lacks these). */
  nodeStatus?(): NativeNodeStatus;
  nodeStartReason?(): string;
  nodeNotify?(key: string, title: string, text: string, options: string[], urgent: boolean, expiresInMs: number): void;
  nodeNotifyCancel?(key: string): void;
  takeNodeAnswers?(): Array<{ questionId: string; choice: string }>;
  /** The agent's phone tools (MATE-A3, optional: an older APK lacks them). Results arrive as `onPhoneTool` events. */
  phoneTimer?(seconds: number, label: string): string;
  phoneSpeak?(id: string, text: string, language: string): void;
  phoneLocation?(id: string): void;
  /** MATE-A4: an alarm through the system clock and the calendar's editor (an intent, no calendar permission). */
  phoneAlarm?(hour: number, minute: number, label: string): string;
  phoneCalendarEvent?(title: string, startMs: number, endMs: number, location: string, description: string): string;
  /** MATE-A4: accelerometer + light. One `onNodeSensor` event per second with samples. */
  nodeSensorsStart?(kinds: string[]): string;
  nodeSensorsStop?(): void;
  /** MATE-A4: other apps' notifications as keys and app labels only (`onNodeNotif`). The grant is Android's own page. */
  nodeNotifAccess?(): string;
  nodeNotifOpenSettings?(): boolean;
  nodeNotifSetActive?(on: boolean): void;
  /** MATE-A4: usage stats aggregates for a window. */
  nodeUsageAccess?(): string;
  nodeUsageOpenSettings?(): boolean;
  nodeUsageQuery?(windowMin: number): NodeUsageStats | null;
  /** Desk mode (optional): window brightness 0..1 (negative = the system's), immersive system bars. */
  setDesk?(immersive: boolean, brightness: number): void;
  /** Mate node microphone (MP-N15, optional: an APK without it simply has no microphone). */
  nodeAudioStart?(socketId: number, config: Record<string, unknown>): string;
  nodeAudioStop?(state: string, reason: string): void;
  nodeAudioConfig?(config: Record<string, unknown>): void;
  nodeAudioSetSpeaking?(on: boolean): void;
  nodeAudioState?(): string;
  /** Mate node speaker (MP-N16, optional). `tts.*` frames are played natively; JS sets the volume and hears states. */
  nodeSpeakerConfig?(config: Record<string, unknown>): void;
  nodeSpeakerStop?(reason: string): void;
  /** Level of the last ~30 ms of the node microphone, dBFS (power); -120 when it is not listening. */
  nodeAudioLevel?(): number;
  /** Mate node presence camera (MP-N17, optional). JS decides when; a burst answers with labels (`onNodePresence`). */
  nodePresenceStart?(): string;
  nodePresenceStop?(reason: string): void;
  nodePresenceBurst?(id: number, request: Record<string, unknown>): string;
  nodePresenceState?(): string;
  addListener(
    event: 'onSocketOpen' | 'onSocketMessage' | 'onSocketClose' | 'onNodeAnswer' | 'onNodeAudio' | 'onNodeTts' | 'onNodeFrame' | 'onNodePresence' | 'onPhoneTool' | 'onNodeSensor' | 'onNodeNotif',
    handler: (body: Record<string, unknown>) => void,
  ): { remove: () => void };
}

/** Read-only device state for the node status (§3.7). Every part is optional. */
export interface NativeNodeStatus {
  battery?: { pct: number; charging: boolean; plugged?: string | null; tempC?: number | null; health?: string | null };
  screenOn?: boolean;
  thermalStatus?: string;
  locked?: boolean;
  net?: { type: string; rssiDbm?: number | null };
  device?: { model?: string | null; os?: string | null; patch?: string | null };
  sinceBootS?: number;
}

/** What the native microphone tells JS (`onNodeAudio`). Never audio, never text: states, counts, one number. */
export type NodeAudioNativeEvent =
  | { type: 'state'; state: string; reason?: string }
  | { type: 'dropped'; ms: number }
  | { type: 'noisy'; gate_duty_10m: number; threshold: number }
  /** The phone's own gate opened or closed (≤ 100 ms after the voice): the face's mic glyph follows it (§6.3). */
  | { type: 'gate'; open: boolean };

/**
 * What the native speaker tells JS (`onNodeTts`, MP-N16): when a sentence became audible (with its envelope and the
 * time of the first audible sample on THIS phone's clock), when it ended, and the duck. Never audio, never text.
 */
export type NodeTtsNativeEvent =
  | { type: 'started'; utt: string; corr: string; seq: number; startedMs: number; envelope: number[] }
  | { type: 'ended'; utt: string; corr: string; state: 'done' | 'stopped' | 'failed'; playedMs: number; reason: string }
  | { type: 'duck'; on: boolean };

/**
 * What the native presence camera tells JS (`onNodePresence`, MP-N17): the service's state, whether the camera is open
 * (only during a burst), and one burst's LABELS. Never an image, never pixels: numbers and short strings.
 */
export type NodePresenceNativeEvent =
  | { type: 'state'; state: 'stopped' | 'starting' | 'ready' | 'blocked'; reason?: string }
  | { type: 'camera'; open: boolean }
  | {
      type: 'burst';
      id: number;
      present: boolean | null;
      posture: 'upright' | 'leaning' | 'hunched' | null;
      confidence: number;
      upright_deg: number | null;
      frames: number;
      burst_ms: number;
      stage: string;
      reason: string;
    };

/**
 * What native tells JS about a phone tool it ran (`onPhoneTool`, MATE-A3): the end of an utterance, or one coarse fix.
 * `state` is `done | failed | denied | unavailable`; a position is only ever in a `done` location event.
 */
export type PhoneToolNativeEvent =
  | { id: string; kind: 'speak'; state: 'done' | 'failed' | 'unavailable'; error?: string }
  | {
      id: string;
      kind: 'location';
      state: 'done' | 'failed' | 'denied' | 'unavailable';
      error?: string;
      latitude?: number;
      longitude?: number;
      accuracy_m?: number | null;
      at?: number;
    };

/** Usage-stats aggregates for the last `windowMin` minutes. No app names, ever. */
export interface NodeUsageStats {
  windowMin: number;
  screenOnMin: number;
  switches: number;
  longestFocusMin: number;
}

/** `granted` only when the owner enabled the access on Android's own settings page. */
export type NodeSystemAccess = 'granted' | 'denied' | 'unavailable';

/**
 * What the native sensors tell JS (`onNodeSensor`, MATE-A4): one event per second that had samples. `meanDev` / `peakDev`
 * are the mean / max of |‖a‖ − 9.80665| in m/s² over the window, `lux` the mean illuminance. Labels and thresholds are TS.
 */
export type NodeSensorNativeEvent =
  | { type: 'motion'; meanDev: number; peakDev: number; n: number }
  | { type: 'light'; lux: number };

/**
 * What the native notification listener tells JS (`onNodeNotif`, MATE-A4): an opaque `key` (never forwarded) and the
 * posting app's display label. No title, no text, no package, no icon exists on this path. Only while switched on.
 */
export type NodeNotifNativeEvent =
  | { type: 'snapshot'; items: Array<{ key: string; app: string }> }
  | { type: 'posted'; key: string; app: string }
  | { type: 'removed'; key: string };

const native = requireOptionalNativeModule<NativeHermesBackground>('HermesBackground');

/**
 * Background notifications (Android): a foreground service holds its own WebSocket to the phone bridge and
 * posts "Hermes replied" when a phone session goes idle while the app is not on screen.
 * No-op where the native module is missing (tests, iOS, Expo Go).
 *
 * T16+: `openSocket`/`sendSocket`/`closeSocket` expose the service-side OkHttp client (which verifies the
 * bridge TLS chain against the bundled root CA) for the foreground WebSocket, because RN's platform
 * WebSocket ignores the app's network-security-config on Android.
 */
export const HermesBackground = {
  available: native != null,
  /** Start (or reconfigure) the service. `urls` best first; the token stays in app-private storage. */
  configure(urls: string[], token: string, pcName: string, certFingerprint = ''): void {
    native?.configure(urls, token, pcName, certFingerprint);
  },
  stop(): void {
    native?.stop();
  },
  /** While the app is on screen the service stays quiet (the UI already shows the reply). */
  setForeground(foreground: boolean): void {
    native?.setForeground(foreground);
  },
  /**
   * What the reply card may show while the app is closed: `notifyPreview` is the user's switch,
   * the two locks let the service hide the text when the app is locked and the phone is locked.
   * Stored natively (the service runs without React) and survives a reboot with the pairing.
   */
  setPrivacy(notifyPreview: boolean, lockOpen: boolean, lockSend: boolean): void {
    native?.setPrivacy(notifyPreview, lockOpen, lockSend);
  },
  isRunning(): boolean {
    return native?.isRunning() ?? false;
  },
  /** Open a TLS-verified WebSocket; returns the native socket id (null when unavailable). */
  openSocket(url: string): number | null {
    return native?.openSocket(url) ?? null;
  },
  sendSocket(id: number, text: string): void {
    native?.sendSocket(id, text);
  },
  closeSocket(id: number): void {
    native?.closeSocket(id);
  },
  /** Subscribe to a socket event; returns an unsubscribe fn (or undefined when native is missing). */
  onSocketEvent(
    event: 'onSocketOpen' | 'onSocketMessage' | 'onSocketClose',
    handler: (body: Record<string, unknown>) => void,
  ): (() => void) | undefined {
    return native?.addListener(event, handler)?.remove;
  },

  // Mate node (Phase 1). All optional-chained: an APK built before this API simply reports nothing.
  /** Battery, thermal, screen, lock, network, device. Null when the native side cannot say. */
  nodeStatus(): NativeNodeStatus | null {
    try {
      return native?.nodeStatus?.() ?? null;
    } catch {
      return null;
    }
  },
  /** `boot` / `update` once after such a start, else `unknown`. */
  nodeStartReason(): string {
    try {
      return native?.nodeStartReason?.() ?? 'unknown';
    } catch {
      return 'unknown';
    }
  },
  /** A heads-up card for a Mate message; `options` become buttons when previews are allowed. */
  nodeNotify(key: string, title: string, text: string, options: string[], urgent: boolean, expiresInMs: number): void {
    native?.nodeNotify?.(key, title, text, options, urgent, expiresInMs);
  },
  nodeNotifyCancel(key: string): void {
    native?.nodeNotifyCancel?.(key);
  },
  /** Answers tapped on cards since the last call (the store is emptied). */
  takeNodeAnswers(): Array<{ questionId: string; choice: string }> {
    try {
      return native?.takeNodeAnswers?.() ?? [];
    } catch {
      return [];
    }
  },
  /** Fires when a card button was tapped; call `takeNodeAnswers()` in the handler. */
  onNodeAnswer(handler: () => void): (() => void) | undefined {
    return native?.addListener('onNodeAnswer', () => handler())?.remove;
  },

  // The agent's phone tools (MATE-A3). Each is false/`unavailable` in an APK that predates it.
  phoneTimerAvailable: native?.phoneTimer != null,
  phoneSpeakAvailable: native?.phoneSpeak != null,
  phoneLocationAvailable: native?.phoneLocation != null,
  /** Start the system clock's timer (no UI): `ok | unavailable | failed`. Only while the app is on screen. */
  phoneTimer(seconds: number, label: string): 'ok' | 'unavailable' | 'failed' {
    try {
      const r = native?.phoneTimer?.(seconds, label);
      return r === 'ok' || r === 'unavailable' ? r : 'failed';
    } catch {
      return 'failed';
    }
  },
  /** Speak through Android's text-to-speech; the end comes as an `onPhoneTool` event with the same `id`. */
  phoneSpeak(id: string, text: string, language: string): boolean {
    try {
      native?.phoneSpeak?.(id, text, language);
      return native?.phoneSpeak != null;
    } catch {
      return false;
    }
  },
  /** One coarse fix; the answer comes as an `onPhoneTool` event with the same `id`. */
  phoneLocation(id: string): boolean {
    try {
      native?.phoneLocation?.(id);
      return native?.phoneLocation != null;
    } catch {
      return false;
    }
  },
  onPhoneTool(handler: (e: PhoneToolNativeEvent) => void): (() => void) | undefined {
    return native?.addListener('onPhoneTool', (b) => handler(b as unknown as PhoneToolNativeEvent))?.remove;
  },

  // MATE-A4 intents. Each is false/`unavailable` in an APK that predates it.
  phoneAlarmAvailable: native?.phoneAlarm != null,
  phoneCalendarAvailable: native?.phoneCalendarEvent != null,
  /** Set an alarm through the system clock (no UI): `ok | unavailable | failed`. Only while the app is on screen. */
  phoneAlarm(hour: number, minute: number, label: string): 'ok' | 'unavailable' | 'failed' {
    try {
      const r = native?.phoneAlarm?.(hour, minute, label);
      return r === 'ok' || r === 'unavailable' ? r : 'failed';
    } catch {
      return 'failed';
    }
  },
  /** Open the calendar's editor with the event filled in (no calendar permission): `ok | unavailable | failed`. */
  phoneCalendarEvent(title: string, startMs: number, endMs: number, location: string, description: string): 'ok' | 'unavailable' | 'failed' {
    try {
      const r = native?.phoneCalendarEvent?.(title, startMs, endMs, location, description);
      return r === 'ok' || r === 'unavailable' ? r : 'failed';
    } catch {
      return 'failed';
    }
  },

  // MATE-A4 sensors: accelerometer + light. JS decides when; native windows the samples (one event per second).
  nodeSensorsAvailable: native?.nodeSensorsStart != null,
  /** Replace the running set (`motion`, `light`): `"ok"`, `"blocked:no_sensor"` or `"blocked:<reason>"`. Idempotent. */
  nodeSensorsStart(kinds: Array<'motion' | 'light'>): string {
    try {
      return native?.nodeSensorsStart?.([...kinds]) ?? 'blocked:unavailable';
    } catch (e) {
      return `blocked:${(e as Error)?.name || 'error'}`;
    }
  },
  /** Unregister every sensor now. Idempotent. */
  nodeSensorsStop(): void {
    try {
      native?.nodeSensorsStop?.();
    } catch {
      /* nothing to release */
    }
  },
  onNodeSensor(handler: (e: NodeSensorNativeEvent) => void): (() => void) | undefined {
    return native?.addListener('onNodeSensor', (b) => handler(b as unknown as NodeSensorNativeEvent))?.remove;
  },

  // MATE-A4 notifications of other apps: keys + app labels only. The owner grants the access on Android's own page.
  nodeNotifAvailable: native?.nodeNotifSetActive != null,
  nodeNotifAccess(): NodeSystemAccess {
    try {
      const r = native?.nodeNotifAccess?.();
      return r === 'granted' || r === 'denied' ? r : 'unavailable';
    } catch {
      return 'unavailable';
    }
  },
  nodeNotifOpenSettings(): boolean {
    try {
      return native?.nodeNotifOpenSettings?.() === true;
    } catch {
      return false;
    }
  },
  /** Off (the default) = native emits nothing and keeps nothing. On = one snapshot, then posted/removed. */
  nodeNotifSetActive(on: boolean): void {
    try {
      native?.nodeNotifSetActive?.(on);
    } catch {
      /* the next call carries it */
    }
  },
  onNodeNotif(handler: (e: NodeNotifNativeEvent) => void): (() => void) | undefined {
    return native?.addListener('onNodeNotif', (b) => handler(b as unknown as NodeNotifNativeEvent))?.remove;
  },

  // MATE-A4 usage stats: three numbers for a window, no app names.
  nodeUsageAvailable: native?.nodeUsageQuery != null,
  nodeUsageAccess(): NodeSystemAccess {
    try {
      const r = native?.nodeUsageAccess?.();
      return r === 'granted' || r === 'denied' ? r : 'unavailable';
    } catch {
      return 'unavailable';
    }
  },
  nodeUsageOpenSettings(): boolean {
    try {
      return native?.nodeUsageOpenSettings?.() === true;
    } catch {
      return false;
    }
  },
  /** The last `windowMin` minutes (clamped to 1..180 natively); null without the owner's access or on any error. */
  nodeUsageQuery(windowMin: number): NodeUsageStats | null {
    try {
      const r = native?.nodeUsageQuery?.(windowMin);
      if (r == null) return null;
      const ok = [r.windowMin, r.screenOnMin, r.switches, r.longestFocusMin].every((v) => typeof v === 'number' && Number.isFinite(v));
      return ok ? { windowMin: r.windowMin, screenOnMin: r.screenOnMin, switches: r.switches, longestFocusMin: r.longestFocusMin } : null;
    } catch {
      return null;
    }
  },

  // Mate node microphone (MP-N15). JS decides when (src/node/audio.ts); the samples never pass through JS: the native
  // side sends the `audio.*` frames on the node socket itself. False/blocked when the APK predates it.
  nodeAudioAvailable: native?.nodeAudioStart != null,
  /** `"ok"` (the capture outcome follows as a state event) or `"blocked:<reason>"`. Re-attaches when already running. */
  nodeAudioStart(socketId: number, config: Record<string, unknown>): string {
    try {
      return native?.nodeAudioStart?.(socketId, config) ?? 'blocked:unavailable';
    } catch (e) {
      return `blocked:${(e as Error)?.name || 'error'}`;
    }
  },
  /** Release the microphone now. `state` is what `audio.hb` says next: stopped | paused | yielded. */
  nodeAudioStop(state: 'stopped' | 'paused' | 'yielded', reason: string): void {
    try {
      native?.nodeAudioStop?.(state, reason);
    } catch {
      /* nothing to release */
    }
  },
  nodeAudioConfig(config: Record<string, unknown>): void {
    try {
      native?.nodeAudioConfig?.(config);
    } catch {
      /* the next start carries it */
    }
  },
  /** The speaker is playing (MP-N16): the gate gets stricter and `audio.*` frames carry `tts: true`. */
  nodeAudioSetSpeaking(on: boolean): void {
    try {
      native?.nodeAudioSetSpeaking?.(on);
    } catch {
      /* no speaker path in this build */
    }
  },
  onNodeAudio(handler: (e: NodeAudioNativeEvent) => void): (() => void) | undefined {
    return native?.addListener('onNodeAudio', (b) => handler(b as unknown as NodeAudioNativeEvent))?.remove;
  },

  // Mate node speaker (MP-N16). The `tts.*` frames are routed to the native speaker before JS sees the socket's text;
  // `onNodeFrame` is the one light event JS gets for them, so the channel's `touch()` and its 65 s / 120 s rules still
  // see that the PC is talking. False when the APK predates it (the node then does not declare `speaker`).
  nodeSpeakerAvailable: native?.nodeSpeakerConfig != null,
  nodeSpeakerConfig(config: Record<string, unknown>): void {
    try {
      native?.nodeSpeakerConfig?.(config);
    } catch {
      /* the next config carries it */
    }
  },
  /** Silence the speaker now (the node is switched off). */
  nodeSpeakerStop(reason: string): void {
    try {
      native?.nodeSpeakerStop?.(reason);
    } catch {
      /* nothing playing */
    }
  },
  onNodeTts(handler: (e: NodeTtsNativeEvent) => void): (() => void) | undefined {
    return native?.addListener('onNodeTts', (b) => handler(b as unknown as NodeTtsNativeEvent))?.remove;
  },
  /** A `tts.*` frame arrived natively (control frames always, back-to-back chunks at most 4 a second). */
  onNodeFrame(handler: (socketId: number | null) => void): (() => void) | undefined {
    return native?.addListener('onNodeFrame', (b) => handler(typeof b?.id === 'number' ? b.id : null))?.remove;
  },
  /** The node microphone's level over the last ~30 ms, dBFS (power); -120 when it is not listening. */
  nodeAudioLevelDb(): number {
    try {
      const v = native?.nodeAudioLevel?.();
      return typeof v === 'number' && Number.isFinite(v) ? v : -120;
    } catch {
      return -120;
    }
  },

  // Mate node presence camera (MP-N17). JS decides when (src/node/presence.ts); a burst answers with labels only, as an
  // `onNodePresence` event. False/blocked when the APK predates it (the node then does not declare `camera`).
  nodePresenceAvailable: native?.nodePresenceStart != null,
  /** Start the camera service (the notice «Mate: камера»): `"ok"` or `"blocked:<reason>"`. Only from the visible desk activity. */
  nodePresenceStart(): string {
    try {
      return native?.nodePresenceStart?.() ?? 'blocked:unavailable';
    } catch (e) {
      return `blocked:${(e as Error)?.name || 'error'}`;
    }
  },
  /** Release the camera now (aborts a burst in flight). */
  nodePresenceStop(reason: string): void {
    try {
      native?.nodePresenceStop?.(reason);
    } catch {
      /* nothing to release */
    }
  },
  /** One burst: `"ok"` (labels follow as an event), `"busy"` or `"blocked:<reason>"`. */
  nodePresenceBurst(id: number, request: { frames: number; posture: boolean }): string {
    try {
      return native?.nodePresenceBurst?.(id, { ...request }) ?? 'blocked:unavailable';
    } catch (e) {
      return `blocked:${(e as Error)?.name || 'error'}`;
    }
  },
  onNodePresence(handler: (e: NodePresenceNativeEvent) => void): (() => void) | undefined {
    return native?.addListener('onNodePresence', (b) => handler(b as unknown as NodePresenceNativeEvent))?.remove;
  },

  // Desk mode (MP-N5). False when the APK predates it: the desk then keeps the software dim only.
  /** Immersive system bars and the window brightness (`brightness` < 0 hands it back to the system). */
  setDesk(immersive: boolean, brightness: number): boolean {
    if (!native?.setDesk) return false;
    try {
      native.setDesk(immersive, brightness);
      return true;
    } catch {
      return false;
    }
  },
};
