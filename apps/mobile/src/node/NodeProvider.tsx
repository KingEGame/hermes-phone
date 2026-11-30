/**
 * React wiring of the node channel (§2–§4): owns one `NodeChannel` per (paired PC, node name) while the switch is
 * on, feeds it the token store, the TLS-pinned native socket and the address in use, runs the status loop, and
 * turns the channel's events into cards and Android notifications.
 *
 * The face (MP-N4) does not go through React: it subscribes to `nodeEvents.face` from `./events`.
 *
 * Keeping the process alive: the channel lives in the JS runtime of the app process; the existing foreground
 * service (`HermesBridgeService`, type `remoteMessaging`) is what keeps that process running with the app
 * closed, so switching the node on switches that service on (via the bridge's own "background notifications"
 * preference). No new service type, no microphone, no camera.
 */
import React, { createContext, useCallback, useContext, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { AppState, Dimensions, PixelRatio } from 'react-native';
import Constants from 'expo-constants';
import * as Crypto from 'expo-crypto';
import * as Network from 'expo-network';
import * as SecureStore from 'expo-secure-store';
import { HermesBackground } from '../../modules/hermes-background';
import { appVersion, useBridge } from '../bridge/BridgeProvider';
import { addressKind } from '../bridge/network';
import { loadHub } from '../bridge/pairing';
import { deviceKV } from '../bridge/pairing.device';
import { liveDesk } from '../desk/liveDesk';
import { micBusy, setNodeMic, subscribeMic } from '../audio/micLock';
import { liveFace } from '../face/liveFace';
import { NodeAudioController } from './audio';
import { nativeAudio } from './audio.device';
import { NodePresenceController, mergeSensors, thermalLevel } from './presence';
import { nativePresence } from './presence.device';
import { nativeSensors } from './sensors/device';
import { NodeSensorsController } from './sensors/controller';
import { liveSensors } from './sensors/live';
import { NodeChannel, systemClock, type AnswerResult } from './channel';
import { metaConfigStore } from './configCache';
import { nodeEvents, type LinkInfo } from './events';
import { liveIndicators } from './liveIndicators';
import { NodeNotifyHost } from './NodeNotifyHost';
import { NODE_HOST_KEY, SILENT_ALERT_KEY, SILENT_ALERT_MS, SILENT_ALERT_TEXT, SILENT_ALERT_TITLE, normalizeNodeHost, pickNodeBase } from './nodeHost';
import { CONSENT_KEY, NO_LOCAL_CONSENT, ONBOARDED_KEY, parseConsent, serializeConsent, withLocalConsent, type LocalConsent, type SensorKey } from './onboarding';
import { NodeOutbox, TOPIC_EVENT, TOPIC_STATUS } from './outbox';
import { openNodeDb } from './outbox.device';
import { isNodeId, nodeUrl, CAMERA_CAPABILITY, MIC_CAPABILITY, SENSORS_CAPABILITY, SPEAKER_CAPABILITY, type StatusPayload } from './protocol';
import { openNodeSocket } from './socket';
import { nativeSpeaker } from './tts.device';
import { NodeSpeakerBridge } from './tts';
import { StatusReporter, parseStartReason, type NativeSnapshot, type StatusInput } from './status';
import { EMPTY_CARDS, LOCAL_QUIET_MS, PAUSE_MS, activeUntil, cardTitle, notifyKey, quietNow, reduceCards, uiState, withLocalQuiet, type CardAction, type CardState, type NodeUiState } from './view';

const ENABLED_KEY = 'node_enabled';
const NODE_ID_KEY = 'node_id';
/** «Пауза на 1 ч» / «Тихо на 8 ч» of the Mate panel: the end of the window, ms since the epoch. They survive an app restart. */
const PAUSED_UNTIL_KEY = 'node_paused_until';
const QUIET_UNTIL_KEY = 'node_quiet_until';
export const DEFAULT_NODE_ID = 'pixel7';
const PROCESS_START = Date.now();
/** An answer tapped on a card before the ask is known again (app was killed) waits this long for the PC to re-send it. */
const TAP_PATIENCE_MS = 20 * 60_000;

export interface NodeApi {
  /** False until the saved switch and name are read. */
  ready: boolean;
  enabled: boolean;
  setEnabled: (on: boolean) => Promise<void>;
  nodeId: string;
  /** Rename the node; false when the name is not `[a-z0-9_-]{1,32}`. */
  setNodeId: (id: string) => Promise<boolean>;
  /** Where Mate runs when it is not on the hub's PC (e.g. node2); null follows the active hub. */
  nodeHost: string | null;
  /** Set the Mate host ('' follows the hub again); false when the text is not a host name or address. */
  setNodeHost: (raw: string) => Promise<boolean>;
  link: LinkInfo | null;
  state: NodeUiState;
  lastStatus: { at: number; payload: StatusPayload } | null;
  cards: CardState;
  answer: (questionId: string, choice: string) => Promise<AnswerResult>;
  dismissToast: (id: string) => void;
  /** "Try again now": a new token in the store, a changed network, the user's tap. */
  retry: () => void;
  /** End of the pause («Пауза на 1 ч»), or null. While set, the channel is down and the microphone, the camera and the speaker are released. */
  pausedUntil: number | null;
  pause: (ms?: number) => Promise<void>;
  resume: () => Promise<void>;
  /** End of the local quiet window («Тихие часы»), or null. It is laid over the PC's `quiet_hours`; the PC is not told. */
  quietUntil: number | null;
  setLocalQuiet: (on: boolean, ms?: number) => Promise<void>;
  /** This build has the native speaker (for the panel's sensor list). */
  hasSpeaker: boolean;
  /** The owner has been through the first-run wizard («Настроить Mate»). */
  onboarded: boolean;
  setOnboarded: (done: boolean) => Promise<void>;
  /**
   * This phone's own consent per sensor (the wizard's last step). `null` — never asked: the PC's consent decides alone.
   * It is laid over the PC's `consent.*` and can only restrict it.
   */
  localConsent: LocalConsent;
  /** Save the phone's consent for one sensor (`null` forgets the decision). Takes effect within a second. */
  setLocalConsent: (sensor: SensorKey, value: boolean | null) => Promise<void>;
}

const Ctx = createContext<NodeApi | null>(null);

function screenInfo() {
  const s = Dimensions.get('screen');
  const scale = PixelRatio.get();
  return { w: Math.round(s.width * scale), h: Math.round(s.height * scale), density: Math.round(scale * 160), fps_max: 60 };
}

export function NodeProvider({ children }: { children: React.ReactNode }) {
  const bridge = useBridge();
  const bridgeRef = useRef(bridge);
  bridgeRef.current = bridge;

  const [ready, setReady] = useState(false);
  const [enabled, setEnabledState] = useState(false);
  const [nodeId, setNodeIdState] = useState(DEFAULT_NODE_ID);
  const [link, setLink] = useState<LinkInfo | null>(null);
  const [lastStatus, setLastStatus] = useState<{ at: number; payload: StatusPayload } | null>(null);
  const [cards, dispatchCards] = useReducer((s: CardState, a: CardAction) => reduceCards(s, a, Date.now()), EMPTY_CARDS);
  const channelRef = useRef<NodeChannel | null>(null);
  const reporterRef = useRef<StatusReporter | null>(null);
  const [nodeHost, setNodeHostState] = useState<string | null>(null);
  const nodeHostRef = useRef<string | null>(null);
  nodeHostRef.current = nodeHost;
  const [pausedUntil, setPausedUntil] = useState<number | null>(null);
  const [quietUntil, setQuietUntil] = useState<number | null>(null);
  const quietUntilRef = useRef<number | null>(null);
  quietUntilRef.current = quietUntil;
  const [hasSpeaker, setHasSpeaker] = useState(false);
  const [onboarded, setOnboardedState] = useState(false);
  const [localConsent, setLocalConsentState] = useState<LocalConsent>(NO_LOCAL_CONSENT);
  const localConsentRef = useRef<LocalConsent>(NO_LOCAL_CONSENT);
  localConsentRef.current = localConsent;
  const paused = pausedUntil !== null;

  useEffect(() => {
    void Promise.all([
      SecureStore.getItemAsync(ENABLED_KEY),
      SecureStore.getItemAsync(NODE_ID_KEY),
      SecureStore.getItemAsync(NODE_HOST_KEY),
      SecureStore.getItemAsync(PAUSED_UNTIL_KEY),
      SecureStore.getItemAsync(QUIET_UNTIL_KEY),
      SecureStore.getItemAsync(ONBOARDED_KEY),
      SecureStore.getItemAsync(CONSENT_KEY.mic),
      SecureStore.getItemAsync(CONSENT_KEY.camera),
    ]).then(([on, id, host, pausedRaw, quietRaw, onboardedRaw, consentMic, consentCamera]) => {
      setOnboardedState(onboardedRaw === '1');
      const saved = { mic: parseConsent(consentMic), camera: parseConsent(consentCamera) };
      localConsentRef.current = saved;
      setLocalConsentState(saved);
      // A window that ended while the app was closed is simply over.
      setPausedUntil(activeUntil(pausedRaw ? Number(pausedRaw) : null, Date.now()));
      setQuietUntil(activeUntil(quietRaw ? Number(quietRaw) : null, Date.now()));
      setEnabledState(on === '1');
      if (id && isNodeId(id)) setNodeIdState(id);
      if (host && normalizeNodeHost(host)) setNodeHostState(normalizeNodeHost(host) ?? null);
      setReady(true);
    });
  }, []);

  const setNodeHost = useCallback(async (raw: string) => {
    const host = normalizeNodeHost(raw);
    if (host === undefined) return false;
    if (host) await SecureStore.setItemAsync(NODE_HOST_KEY, host);
    else await SecureStore.deleteItemAsync(NODE_HOST_KEY);
    setNodeHostState(host);
    return true;
  }, []);

  const setEnabled = useCallback(async (on: boolean) => {
    await SecureStore.setItemAsync(ENABLED_KEY, on ? '1' : '0');
    // The channel lives in the app process; the foreground service keeps that process alive in the background.
    if (on && !bridgeRef.current.backgroundNotify) await bridgeRef.current.setBackgroundNotify(true);
    setEnabledState(on);
  }, []);

  const setNodeId = useCallback(async (id: string) => {
    const clean = id.trim().toLowerCase();
    if (!isNodeId(clean)) return false;
    await SecureStore.setItemAsync(NODE_ID_KEY, clean);
    setNodeIdState(clean);
    return true;
  }, []);

  const setOnboarded = useCallback(async (done: boolean) => {
    await SecureStore.setItemAsync(ONBOARDED_KEY, done ? '1' : '0');
    setOnboardedState(done);
  }, []);
  const setLocalConsent = useCallback(async (sensor: SensorKey, value: boolean | null) => {
    // The ref moves first: the microphone's and the camera's next look (every second) already reads the new answer.
    localConsentRef.current = { ...localConsentRef.current, [sensor]: value };
    setLocalConsentState(localConsentRef.current);
    if (value === null) await SecureStore.deleteItemAsync(CONSENT_KEY[sensor]);
    else await SecureStore.setItemAsync(CONSENT_KEY[sensor], serializeConsent(value));
  }, []);

  const pause = useCallback(async (ms: number = PAUSE_MS) => {
    const until = Date.now() + ms;
    await SecureStore.setItemAsync(PAUSED_UNTIL_KEY, String(until));
    setPausedUntil(until);
  }, []);
  const resume = useCallback(async () => {
    await SecureStore.deleteItemAsync(PAUSED_UNTIL_KEY);
    setPausedUntil(null);
  }, []);
  const setLocalQuiet = useCallback(async (on: boolean, ms: number = LOCAL_QUIET_MS) => {
    if (on) {
      const until = Date.now() + ms;
      await SecureStore.setItemAsync(QUIET_UNTIL_KEY, String(until));
      setQuietUntil(until);
    } else {
      await SecureStore.deleteItemAsync(QUIET_UNTIL_KEY);
      setQuietUntil(null);
    }
  }, []);
  // The agent's phone tools and the Mate panel read the pause from the sensor store (MATE-A4): «Пауза» turns the sensors,
  // the position and the calendar tools off at once. Until the saved pause is read the store refuses everything.
  useEffect(() => {
    if (ready) liveSensors.setPausedUntil(pausedUntil);
  }, [ready, pausedUntil]);
  // The pause and the local quiet window end on their own: one timer to each end.
  useEffect(() => {
    if (pausedUntil === null) return;
    const t = setTimeout(() => void resume(), Math.max(0, pausedUntil - Date.now()));
    return () => clearTimeout(t);
  }, [pausedUntil, resume]);
  useEffect(() => {
    if (quietUntil === null) return;
    const t = setTimeout(() => void setLocalQuiet(false), Math.max(0, quietUntil - Date.now()));
    return () => clearTimeout(t);
  }, [quietUntil, setLocalQuiet]);

  const hubKey = bridge.activeHubKey;
  const hasToken = !!bridge.pairing.token;

  useEffect(() => {
    if (!ready || !enabled || paused || !bridge.ready || !hubKey || !hasToken) {
      setLink(null);
      return;
    }
    let cancelled = false;
    let teardown: (() => void) | null = null;

    void (async () => {
      const db = await openNodeDb(hubKey);
      const outbox = new NodeOutbox(db, { newInstallId: () => Crypto.randomUUID() });
      await outbox.open();
      if (cancelled) return;

      const startReason = parseStartReason(HermesBackground.nodeStartReason());
      const build = Constants.expoConfig?.android?.versionCode ?? 0;
      // The desk microphone's brain (MP-N15): WHEN the native microphone may run. Absent in an APK without the native part.
      const audio: NodeAudioController | null = nativeAudio.available
        ? new NodeAudioController({
            native: nativeAudio,
            clock: systemClock,
            config: () => withLocalConsent(withLocalQuiet(channel.getConfig(), quietUntilRef.current, Date.now()), localConsentRef.current),
            socketId: () => channel.nativeSocketId(),
            appActive: () => AppState.currentState === 'active',
            micBusy,
            minutesNow: () => {
              const d = new Date();
              return d.getHours() * 60 + d.getMinutes();
            },
            emitEvent: (payload) => void channel.emit(TOPIC_EVENT, payload),
            onChange: () => {
              reporter.poke();
              pushMicIndicator();
            },
            onGate: (open) => liveIndicators.setGate(open), // the glyph follows the phone's own gate within a frame (§6.3)
            setNodeMic,
          })
        : null;
      // The face's indicator strip: what the microphone is doing and why (voice spec §6.3). Cheap; also called every second.
      const pushMicIndicator = () => {
        const i = audio?.indicator();
        liveIndicators.setMic({ present: audio !== null, state: i?.state ?? 'stopped', why: i?.why ?? null, gate: i?.gate ?? false });
      };
      // The presence camera's brain (MP-N17): WHEN a front-camera burst may run, and the label frame after it. The camera and
      // the models are native and answer with labels only. Absent in an APK without the native part.
      const presence: NodePresenceController | null = nativePresence.available
        ? new NodePresenceController({
            native: nativePresence,
            clock: systemClock,
            config: () => withLocalConsent(withLocalQuiet(channel.getConfig(), quietUntilRef.current, Date.now()), localConsentRef.current),
            appActive: () => AppState.currentState === 'active',
            minutesNow: () => {
              const d = new Date();
              return d.getHours() * 60 + d.getMinutes();
            },
            heat: () => {
              const s = HermesBackground.nodeStatus();
              return { tempC: s?.battery?.tempC ?? null, status: thermalLevel(s?.thermalStatus) };
            },
            sendPresence: (payload) => channel.sendPresence(payload),
            emitEvent: (payload) => void channel.emit(TOPIC_EVENT, payload),
            onChange: (_state, view) => {
              reporter.poke();
              liveIndicators.setCamera(view);
            },
            onResult: (present) => liveDesk.onPresence(present), // someone sat down: wake the desk screen, locally
          })
        : null;
      // The phone's other sensors (MATE-A4): motion and light (SensorManager), other apps' notifications (counts and labels only),
      // usage numbers. Each has its own flag in `liveSensors`; this decides WHEN it may run. Absent in an APK without the native part.
      const sensors: NodeSensorsController | null =
        nativeSensors.motionLightAvailable || nativeSensors.notifAvailable || nativeSensors.usageAvailable
          ? new NodeSensorsController({
              native: nativeSensors,
              now: () => Date.now(),
              consent: () => liveSensors.getConsent(),
              pausedUntil: () => liveSensors.getPausedUntil(),
              quiet: () => quietNow(channel.getConfig().quiet_hours, quietUntilRef.current, Date.now()),
              pcConsent: () => channel.getConfig().consent.sensors === true,
              link: () => {
                const l = channel.info();
                return { live: l.kind === 'live', sensorsFeature: l.features?.sensors ?? 0 };
              },
              appActive: () => AppState.currentState === 'active',
              send: (payload) => channel.sendSensors(payload),
              emitPickedUp: () => void channel.emit(TOPIC_EVENT, { kind: 'picked_up' }),
              onPickup: () => liveDesk.wake(Date.now()),
              onAmbient: (bucket) => liveDesk.setAmbient(bucket),
              onChange: (views) => {
                liveSensors.setViews(views);
                reporter.poke();
              },
            })
          : null;
      // The node speaker (MP-N16): plays `tts.*` natively; JS only hears when a sentence became audible and keeps the
      // channel's "the PC is talking" clock honest for frames that never reach it.
      const speaker: NodeSpeakerBridge | null = nativeSpeaker.available
        ? new NodeSpeakerBridge({
            native: nativeSpeaker,
            events: nodeEvents,
            touch: (id) => channel.touch(id),
            config: () => channel.getConfig(),
          })
        : null;
      const channel: NodeChannel = new NodeChannel({
        nodeId,
        clock: systemClock,
        events: nodeEvents,
        openSocket: openNodeSocket,
        outbox,
        config: metaConfigStore(outbox),
        device: { appVersion: appVersion(), build, display: screenInfo() },
        // `mic` / `speaker` / `camera` are declared only by a build that has the native part; the gateway still answers
        // NOT_ENABLED for the microphone and the camera until the owner's consent is in the config (§2.8). The speaker needs
        // no consent (§6.1).
        extraCapabilities: [...(audio ? [MIC_CAPABILITY] : []), ...(speaker ? [SPEAKER_CAPABILITY] : []), ...(presence ? [CAMERA_CAPABILITY] : []), ...(sensors ? [SENSORS_CAPABILITY] : [])],
        sensors: mergeSensors(audio?.sensors, presence?.sensors, sensors?.control()),
        // The best address first (what the bridge socket uses), then the PC's other known ones, two tries each.
        url: (attempt) => {
          const b = bridgeRef.current;
          const pick = pickNodeBase({ override: nodeHostRef.current, activeUrl: b.activeUrl, addresses: b.pairing.addresses, attempt });
          return pick ? nodeUrl(pick) : null;
        },
        // Read the store on EVERY (re)connect: the bridge socket may have rotated the token meanwhile (§2.3).
        getToken: async () => {
          const rec = bridgeRef.current.hubs.find((h) => h.key === hubKey);
          return rec ? ((await loadHub(deviceKV, rec))?.token ?? null) : null;
        },
      });
      const reporter = new StatusReporter({
        clock: systemClock,
        intervalS: () => channel.getConfig().status.interval_s,
        emit: async (topic, payload) => {
          if (topic === TOPIC_STATUS) setLastStatus({ at: Date.now(), payload: payload as StatusPayload });
          await channel.emit(topic, payload);
        },
        read: async (): Promise<StatusInput | null> => {
          const stats = await outbox.stats();
          const face = channel.faceInfo();
          const desk = liveDesk.current();
          return {
            nowMs: Date.now(),
            snapshot: (HermesBackground.nodeStatus() ?? {}) as NativeSnapshot,
            app: { version: appVersion(), build, startedAtMs: PROCESS_START },
            startReason,
            configVersion: channel.info().configVersion,
            config: channel.getConfig(),
            netPath: bridgeRef.current.activeUrl ? addressKind(bridgeRef.current.activeUrl) : null,
            screenMode: desk ? desk.mode : AppState.currentState === 'active' ? 'app' : 'background',
            screenBrightness: desk ? desk.level : null,
            dimReason: desk ? desk.reason : null,
            face,
            outbox: { pending: stats.pending, oldestAgeS: stats.oldestAgeS },
            sensorsOn: { mic: audio?.listening() ?? false, camera: presence?.cameraOpen() ?? false, sensors: sensors?.reporting() ?? false }, // sensors: true only while something is being REPORTED to the PC (the gateway compares it with consent.sensors)
          };
        },
      });
      channelRef.current = channel;
      reporterRef.current = reporter;

      // Asks the phone knows about, to re-post as notifications when the app goes to the background.
      const openAsks = new Map<string, { text: string; options: string[]; urgent: boolean; localExpiresMs: number }>();
      // Taps on a card that happened before the channel knew the ask (JS restarted): retried when it is re-sent.
      const pendingTaps: Array<{ questionId: string; choice: string; at: number }> = [];

      const post = (key: string, text: string, options: string[], urgent: boolean, localExpiresMs: number) =>
        HermesBackground.nodeNotify(key, cardTitle(urgent), text, options, urgent, Math.max(0, localExpiresMs - Date.now()));

      const tap = async (questionId: string, choice: string) => {
        const r = await channel.answer(questionId, choice);
        if (!r.ok && r.reason === 'unknown') pendingTaps.push({ questionId, choice, at: Date.now() });
        return r;
      };
      const drain = () => {
        for (const a of HermesBackground.takeNodeAnswers()) void tap(a.questionId, a.choice);
      };

      const offLink = nodeEvents.link.on((l) => {
        setLink(l);
        if (l.kind === 'live') reporter.poke();
        audio?.onLink(l);
        presence?.onLink(l);
        sensors?.onLink(l.kind === 'live');
      });
      const offConfig = nodeEvents.config.on((c) => {
        audio?.onConfig(c.previous, c.config);
        presence?.onConfig(c.previous, c.config);
        sensors?.onConfig(c.config.consent.sensors === true);
        speaker?.onConfig(c.config);
        pushMicIndicator();
      });
      const offCtl = nodeEvents.audio.on((e) => {
        audio?.onCtl(e);
        pushMicIndicator();
      });
      const offMic = subscribeMic(() => {
        audio?.onMicChange();
        pushMicIndicator();
      });
      // Quiet hours begin and end on the clock, not on an event: one cheap look per second.
      const audioTick = audio
        ? setInterval(() => {
            audio.tick();
            pushMicIndicator();
          }, 1000)
        : null;
      // Bursts are due, quiet hours and heat change on the clock too: the same one look per second.
      const presenceTick = presence ? setInterval(() => presence.tick(), 1000) : null;
      // The other sensors' gate is re-read on the same one look per second (a flag, the pause, quiet hours, the link).
      const sensorsTick = sensors ? setInterval(() => sensors.tick(), 1000) : null;
      // The listening meter of the face follows the LOCAL microphone level (no round trip to the PC, §6.3): ten looks a
      // second, and only while the face is in `listening` (the native call is skipped otherwise).
      const meterTick = audio
        ? setInterval(() => {
            const face = liveFace();
            if (face.expression === 'listening') face.feedMicDb(HermesBackground.nodeAudioLevelDb());
          }, 100)
        : null;
      const offNotify = nodeEvents.notify.on((e) => {
        dispatchCards(e);
        if (e.type === 'tell') {
          if (AppState.currentState !== 'active' || e.urgent) post(notifyKey(e), e.text, [], e.urgent, e.localExpiresMs);
        } else if (e.type === 'ask') {
          openAsks.set(e.questionId, { text: e.text, options: e.options, urgent: e.urgent, localExpiresMs: e.localExpiresMs });
          if (AppState.currentState !== 'active' || e.urgent) post(notifyKey(e), e.text, e.options, e.urgent, e.localExpiresMs);
          // A tap made while the ask was unknown can be delivered now.
          for (let i = pendingTaps.length - 1; i >= 0; i--) {
            const p = pendingTaps[i]!;
            if (Date.now() - p.at > TAP_PATIENCE_MS) pendingTaps.splice(i, 1);
            else if (p.questionId === e.questionId) {
              pendingTaps.splice(i, 1);
              void channel.answer(p.questionId, p.choice);
            }
          }
        } else if (e.type === 'ask_close') {
          openAsks.delete(e.questionId);
          HermesBackground.nodeNotifyCancel(e.questionId);
        }
      });
      const offAnswer = HermesBackground.onNodeAnswer(drain);
      const offApp = AppState.addEventListener('change', (st) => {
        audio?.onApp(st === 'active'); // a resume is the one moment a refused microphone start may be tried again
        presence?.onApp(st === 'active'); // ... and the camera's
        sensors?.onApp(st === 'active'); // ... and the motion / light sensors'
        if (st === 'active') {
          // The in-app cards are in front now: drop the shade copies, then catch up.
          for (const q of openAsks.keys()) HermesBackground.nodeNotifyCancel(q);
          drain();
          channel.kick();
        } else {
          for (const [q, a] of openAsks) if (a.localExpiresMs > Date.now()) post(q, a.text, a.options, a.urgent, a.localExpiresMs);
        }
        reporter.poke();
      });
      let offNet: { remove: () => void } | null = null;
      try {
        offNet = Network.addNetworkStateListener(() => {
          channel.kick();
          reporter.poke();
        });
      } catch {
        /* no network listener on this platform: foreground kicks still work */
      }

      await channel.start();
      // The desk reads the config the channel holds (the cache included: a restart does not re-push it).
      liveDesk.setConfig(channel.getConfig());
      reporter.start();
      audio?.start();
      presence?.start();
      sensors?.start();
      if (presence) liveIndicators.setCamera(presence.view());
      speaker?.start();
      setHasSpeaker(speaker !== null);
      pushMicIndicator();
      drain();

      teardown = () => {
        offLink();
        offConfig();
        offCtl();
        offMic();
        if (audioTick) clearInterval(audioTick);
        if (meterTick) clearInterval(meterTick);
        if (presenceTick) clearInterval(presenceTick);
        if (sensorsTick) clearInterval(sensorsTick);
        audio?.dispose(); // switching the node off releases the microphone with it
        presence?.dispose(); // ... and the camera
        sensors?.dispose(); // ... and the motion, light, notification and usage sensors
        speaker?.dispose(); // ... and silences the speaker
        liveIndicators.reset(); // no glyph for a node that is off
        offNotify();
        offAnswer?.();
        offApp.remove();
        offNet?.remove();
        reporter.stop();
        channel.stop('switched_off');
        for (const q of openAsks.keys()) HermesBackground.nodeNotifyCancel(q);
        if (channelRef.current === channel) channelRef.current = null;
        if (reporterRef.current === reporter) reporterRef.current = null;
        dispatchCards({ type: 'reset' });
      };
      if (cancelled) teardown();
    })();

    return () => {
      cancelled = true;
      teardown?.();
      setLink(null);
    };
  }, [ready, enabled, paused, nodeId, hubKey, hasToken, bridge.ready]);

  // A new Mate host in Settings: redial at once.
  useEffect(() => {
    channelRef.current?.kick();
  }, [nodeHost]);

  // "Mate не отвечает": the link has not been live for five minutes while the node is on. One notification, withdrawn
  // when the link comes back. `sinceMs` restarts at every connecting/offline flap, so the clock is kept here.
  const downSince = useRef<number | null>(null);
  useEffect(() => {
    const kind = link?.kind;
    if (!enabled || !ready || kind === 'live' || kind === 'disabled' || kind === 'stopped' || kind === undefined) {
      if (kind === 'live' || !enabled) HermesBackground.nodeNotifyCancel?.(SILENT_ALERT_KEY);
      if (kind === 'live' || !enabled) downSince.current = null;
      return;
    }
    if (downSince.current === null) downSince.current = Date.now();
    const wait = Math.max(0, SILENT_ALERT_MS - (Date.now() - downSince.current));
    const t = setTimeout(() => HermesBackground.nodeNotify?.(SILENT_ALERT_KEY, SILENT_ALERT_TITLE, SILENT_ALERT_TEXT, [], true, 0), wait);
    return () => clearTimeout(t);
  }, [enabled, ready, link?.kind]);

  // The bridge moved to another address (home Wi-Fi ↔ Tailscale): redial the node channel too.
  useEffect(() => {
    channelRef.current?.kick();
  }, [bridge.activeUrl]);

  // Cards fade on their own; one tick per second while any is showing.
  const showing = cards.toasts.length + cards.asks.length > 0;
  useEffect(() => {
    if (!showing) return;
    const t = setInterval(() => dispatchCards({ type: 'prune', now: Date.now() }), 1000);
    return () => clearInterval(t);
  }, [showing]);

  const answer = useCallback(async (questionId: string, choice: string): Promise<AnswerResult> => {
    const ch = channelRef.current;
    if (!ch) return { ok: false, reason: 'unknown' };
    const r = await ch.answer(questionId, choice);
    if (r.ok) HermesBackground.nodeNotifyCancel(questionId);
    return r;
  }, []);
  const dismissToast = useCallback((id: string) => dispatchCards({ type: 'dismiss_toast', id }), []);
  const retry = useCallback(() => channelRef.current?.kick(), []);

  const value = useMemo<NodeApi>(
    () => ({ ready, enabled, setEnabled, nodeId, setNodeId, nodeHost, setNodeHost, link, state: uiState(enabled, link), lastStatus, cards, answer, dismissToast, retry, pausedUntil, pause, resume, quietUntil, setLocalQuiet, hasSpeaker, onboarded, setOnboarded, localConsent, setLocalConsent }),
    [ready, enabled, setEnabled, nodeId, setNodeId, nodeHost, setNodeHost, link, lastStatus, cards, answer, dismissToast, retry, pausedUntil, pause, resume, quietUntil, setLocalQuiet, hasSpeaker, onboarded, setOnboarded, localConsent, setLocalConsent],
  );

  return (
    <Ctx.Provider value={value}>
      {children}
      <NodeNotifyHost cards={cards} onAnswer={(q, c) => void answer(q, c)} onDismissToast={dismissToast} />
    </Ctx.Provider>
  );
}

export function useNode(): NodeApi {
  const v = useContext(Ctx);
  if (!v) throw new Error('useNode must be used inside <NodeProvider>');
  return v;
}
