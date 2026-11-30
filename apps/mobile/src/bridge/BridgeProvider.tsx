/**
 * One provider for the whole app: pairing, live socket, mirrored sessions/messages, outbox.
 */
import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { AppState, PermissionsAndroid, Platform } from 'react-native';
import * as SecureStore from 'expo-secure-store';
import { HermesBackground } from '../../modules/hermes-background';
import { HermesWidget } from '../../modules/hermes-widget';
import Constants from 'expo-constants';
import { BridgeClient, isBridgeError, newClientMessageId } from './client';
import {
  applyEvent,
  dropApproval,
  setApprovals,
  dropOutbox,
  emptyMirror,
  enqueue,
  markOutbox,
  setMessages,
  setOutbox,
  setSessions,
  upsertSession,
  type MirrorState,
} from './mirror';
import { flushQueue, restoreQueue, type DeliveryResult, type QueueItem } from './messageQueue';
import { loadMessageQueue, saveMessageQueue, clearMessageQueue } from './messageQueueStore';
import { stateFromMirror } from '../widget/status';
import {
  forgetHub,
  hubKeyFor,
  loadHub,
  loadHubState,
  persistAddresses,
  renameHub as renameStoredHub,
  saveHub,
  setActiveHub,
  type HubRecord,
  type Pairing,
} from './pairing';
import { defaultBaseUrl, deviceKV } from './pairing.device';
import { loadLockSettings, pushNotificationPrivacy, readDeviceAuth, unlock } from '../security/app-lock';
import { gateSend } from '../settings/prefs';
import { BridgeSocket, type SocketState } from './socket';
import { pickBridgeWebSocket } from './nativeSocket';
import { useThemeFromPC } from '../theme';
import type { Attachment, Health, PairCompleteResponse, Session } from './types';
import { describeError } from './errors';
import { resolveChatProject, isStaleProjectError, type ProjectContext } from './projectContext';
import { addressKind, mergeAddresses, pickBest, type AddressKind } from './network';
import { livePhoneTools } from '../phoneTools/live';

export type Connection = 'unpaired' | 'connecting' | 'online' | 'offline' | 'revoked';

/** Existing session (any source) wins; a bare chatId is a new phone chat with no session yet. */
export interface SendTarget {
  sessionId?: string | null;
  chatId?: string | null;
}

interface BridgeApi {
  ready: boolean;
  /** The hub in use (its addresses, token, device id). */
  pairing: Pairing;
  /** Every PC this phone is paired with, newest first. */
  hubs: HubRecord[];
  /** Storage key of the hub in use (null when nothing is paired). */
  activeHubKey: string | null;
  /** Address in use right now (picked from pairing.addresses: LAN when home, Tailscale outside). */
  activeUrl: string;
  activeKind: AddressKind | null;
  connection: Connection;
  health: Health | null;
  lastError: string | null;
  mirror: MirrorState;
  hasMoreSessions: boolean;
  client: BridgeClient;
  completePairing: (baseUrl: string, res: PairCompleteResponse) => Promise<void>;
  /** Switch the whole app (socket, lists, background service) to another paired PC. */
  switchHub: (key: string) => Promise<void>;
  /** Label this PC in the switcher; empty clears it back to the PC's own name. */
  renameHub: (key: string, name: string | null) => Promise<void>;
  /** Revoke and forget one PC. Resolves true when another hub is still paired. */
  removeHub: (key: string) => Promise<boolean>;
  /** Disconnect the hub in use. Resolves true when another hub is still paired. */
  unpair: () => Promise<boolean>;
  refreshSessions: () => Promise<void>;
  /** Re-read the cards waiting for a tap (`GET /v1/pending`). */
  refreshApprovals: () => Promise<void>;
  /** Answer a card: choice from its actions, `text` for clarify's "Other". */
  resolveApproval: (id: string, choice: string, text?: string) => Promise<void>;
  loadOlderSessions: () => Promise<void>;
  refreshHealth: () => Promise<Health | null>;
  /** Load (or incrementally update) a session's messages and keep it live. */
  openSession: (sessionId: string) => Promise<void>;
  closeSession: (sessionId: string) => void;
  newChat: (project?: string) => Promise<string>;
  /**
   * The project the user last opened (`ProjectScreen`). Home/Sessions «New chat» start inside it;
   * null means a plain chat. Cleared when the projects list opens or the hub changes.
   */
  currentProject: ProjectContext | null;
  /** Publish / drop that context: `{slug,name}` from a project screen, null from the projects list. */
  setCurrentProject: (project: ProjectContext | null) => void;
  send: (target: SendTarget, text: string, attachments?: Attachment[]) => Promise<void>;
  /**
   * Fingerprint / PIN before a message leaves the phone («unlock to send», Settings → Security).
   * Resolves false when the owner cancelled — nothing was sent and nothing was queued.
   */
  confirmSend: () => Promise<boolean>;
  retry: (clientMessageId: string) => Promise<void>;
  discard: (clientMessageId: string) => void;
  /** Background "Hermes replied" notifications while the app is closed (Android foreground service). */
  backgroundNotify: boolean;
  backgroundAvailable: boolean;
  setBackgroundNotify: (on: boolean) => Promise<void>;
  /** Ask the PC to speak its replies ("answer with voice"); off by default. */
  voiceReplies: boolean;
  setVoiceReplies: (on: boolean) => Promise<void>;
  /**
   * Listen for the wake phrase («Привет, Гермес») while the app is open, so a conversation can start
   * without touching the screen. Off by default — it keeps the microphone busy and costs battery.
   */
  wakeWord: boolean;
  setWakeWord: (on: boolean) => Promise<void>;
  /** Re-probe all known PC addresses and switch to the best reachable one. */
  reresolve: () => Promise<string | null>;
  /** Wait until a phone chat has become a Hermes session (first agent pickup). */
  resolveChat: (chatId: string, timeoutMs?: number) => Promise<Session | null>;
}

const Ctx = createContext<BridgeApi | null>(null);
const PAGE = 50;
const PROBE_TIMEOUT_MS = 2500;
const BG_KEY = 'bg_notify';
const VOICE_KEY = 'voice_replies';
const WAKE_KEY = 'wake_word';

const blankPairing = (): Pairing => ({
  baseUrl: defaultBaseUrl(),
  addresses: [],
  token: null,
  deviceId: null,
  pcName: null,
  hubId: null,
});

async function ensureNotificationPermission(): Promise<boolean> {
  if (Platform.OS !== 'android' || (Platform.Version as number) < 33) return true;
  const perm = 'android.permission.POST_NOTIFICATIONS' as const;
  if (await PermissionsAndroid.check(perm)) return true;
  return (await PermissionsAndroid.request(perm)) === PermissionsAndroid.RESULTS.GRANTED;
}

export function BridgeProvider({ children }: { children: React.ReactNode }) {
  const [ready, setReady] = useState(false);
  const [pairing, setPairing] = useState<Pairing>(blankPairing);
  const [hubs, setHubs] = useState<HubRecord[]>([]);
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [socketState, setSocketState] = useState<SocketState>('idle');
  const [revoked, setRevoked] = useState(false);
  const [health, setHealth] = useState<Health | null>(null);
  const [lastError, setLastError] = useState<string | null>(null);
  const [mirror, setMirror] = useState<MirrorState>(emptyMirror);
  const [nextBefore, setNextBefore] = useState<number | null>(null);
  const [activeUrl, setActiveUrl] = useState('');
  const resolving = useRef<Promise<string | null> | null>(null);
  const [backgroundNotify, setBgNotify] = useState(true);
  const [voiceReplies, setVoiceRepliesState] = useState(false);
  // Wake word: off unless the user turned it on in Settings (it holds the mic and drains battery).
  const [wakeWord, setWakeWordState] = useState(false);
  const mirrorRef = useRef<MirrorState>(emptyMirror);
  // Project context for «New chat» — a ref so `newChat` reads the latest one without re-renders.
  const [currentProject, setCurrentProjectState] = useState<ProjectContext | null>(null);
  const projectRef = useRef<ProjectContext | null>(null);
  const setCurrentProject = useCallback((project: ProjectContext | null) => {
    projectRef.current = project;
    setCurrentProjectState(project);
  }, []);
  const openSessions = useRef(new Set<string>());
  const socketRef = useRef<BridgeSocket | null>(null);
  const hubsRef = useRef<HubRecord[]>([]);
  const activeKeyRef = useRef<string | null>(null);
  // Durable queue: hydrated per hub after the pairing loads, written back on every change, flushed
  // oldest-first on every hello. `flushing` keeps two runs from interleaving the order.
  const queueReady = useRef(false);
  const flushing = useRef(false);
  const flushAgain = useRef(false);
  const flushRef = useRef<() => Promise<void>>(async () => {});

  const update = useCallback((fn: (s: MirrorState) => MirrorState) => {
    // The ref is the source of truth (delivery, persistence and the queue read it synchronously);
    // React only renders the result. Computing from the ref, not from a queued setState updater,
    // keeps two updates in the same tick from overwriting each other.
    const next = fn(mirrorRef.current);
    mirrorRef.current = next;
    setMirror(next);
  }, []);

  const applyHubs = useCallback((next: HubRecord[]) => {
    hubsRef.current = next;
    setHubs(next);
  }, []);

  const applyActiveKey = useCallback((next: string | null) => {
    activeKeyRef.current = next;
    setActiveKey(next);
  }, []);

  const baseUrl = activeUrl || pairing.baseUrl;
  const client = useMemo(() => new BridgeClient({ baseUrl, token: pairing.token }), [baseUrl, pairing.token]);
  const pairingRef = useRef(pairing);
  pairingRef.current = pairing;

  /** Where the phone stands with the PC — declared early: sending and the queue flush depend on it. */
  const connection: Connection = !pairing.token
    ? 'unpaired'
    : revoked
      ? 'revoked'
      : socketState === 'open'
        ? 'online'
        : socketState === 'closed'
          ? 'offline'
          : 'connecting';

  /**
   * Bring the app onto one hub: its pairing drives the client/socket, and everything that belonged to
   * the previous PC (mirror, session cursor, health, cards) is dropped — two PCs never share history.
   * The message queue is per PC too: it is reloaded from the durable store, so a draft sent while the
   * app was killed still goes out when this hub comes back.
   */
  const adopt = useCallback(
    async (record: HubRecord | null) => {
      const p = record ? await loadHub(deviceKV, record) : null;
      const key = record?.key ?? null;
      // Stop persistence of the old PC's queue before the mirror is cleared.
      queueReady.current = false;
      mirrorRef.current = emptyMirror;
      setMirror(emptyMirror);
      openSessions.current.clear();
      setNextBefore(null);
      setHealth(null);
      setLastError(null);
      setRevoked(false);
      // A project belongs to one PC's folders: the new hub starts with a plain chat.
      setCurrentProject(null);
      applyActiveKey(key);
      const next = p ?? blankPairing();
      pairingRef.current = next;
      setPairing(next);
      setActiveUrl(p ? p.addresses[0] ?? p.baseUrl : '');
      // Whatever was queued for this PC before the app died comes back (interrupted sends become
      // `queued`, expired entries are dropped); the socket's hello delivers them in order.
      const restored = key ? restoreQueue(await loadMessageQueue(key)) : [];
      if (restored.length) {
        const withQueue = setOutbox(mirrorRef.current, restored);
        mirrorRef.current = withQueue;
        setMirror(withQueue);
      }
      queueReady.current = true;
      if (socketRef.current?.getState() === 'open') void flushRef.current();
    },
    [applyActiveKey, setCurrentProject],
  );

  useEffect(() => {
    void (async () => {
      const state = await loadHubState(deviceKV);
      applyHubs(state.hubs);
      const record = state.hubs.find((h) => h.key === state.active) ?? state.hubs[0] ?? null;
      await adopt(record);
      setReady(true);
    })();
  }, [applyHubs, adopt]);

  /** Remember new addresses the PC reports (e.g. a new Wi-Fi IP) so roaming keeps working. */
  const learnAddresses = useCallback(async (more: string[] | undefined) => {
    const p = pairingRef.current;
    const key = activeKeyRef.current;
    if (!p.token || !key || !more?.length) return;
    const merged = mergeAddresses(p.addresses, more);
    if (merged.join() === p.addresses.join()) return;
    const next = { ...p, addresses: merged };
    pairingRef.current = next;
    setPairing(next);
    await persistAddresses(deviceKV, key, merged);
  }, []);

  const reresolve = useCallback(async (): Promise<string | null> => {
    if (resolving.current) return resolving.current;
    const run = (async () => {
      const p = pairingRef.current;
      const candidates = mergeAddresses(p.addresses, [p.baseUrl]);
      if (!p.token || !candidates.length) return null;
      const reachable = new Set<string>();
      const seen: string[][] = [];
      const probe = async (u: string): Promise<void> => {
        try {
          const h = await new BridgeClient({ baseUrl: u, timeoutMs: PROBE_TIMEOUT_MS }).health();
          if (p.hubId && h.hub.hubId !== p.hubId) return; // a different PC answered on that IP
          reachable.add(u);
          if (h.hub.addresses) seen.push(h.hub.addresses);
        } catch {
          /* unreachable from here */
        }
      };
      // Slow-link economy: probe the LAN candidates first — if the PC is on this Wi-Fi
      // nothing else is probed (LAN needs no internet and is the fastest path). Only when
      // the LAN round comes up empty do we probe the Tailscale addresses in parallel.
      const lan = candidates.filter((u) => addressKind(u) === 'lan');
      const offLan = candidates.filter((u) => addressKind(u) !== 'lan');
      await Promise.all(lan.map(probe));
      if (reachable.size === 0 && offLan.length) await Promise.all(offLan.map(probe));
      const best = pickBest(candidates, reachable);
      if (best) setActiveUrl((cur) => (cur === best ? cur : best));
      if (seen.length) void learnAddresses(seen.flat());
      return best;
    })();
    resolving.current = run;
    try {
      return await run;
    } finally {
      resolving.current = null;
    }
  }, [learnAddresses]);

  const fail = useCallback(
    (err: unknown) => {
      if (isBridgeError(err) && err.unauthorized) {
        setRevoked(true);
        socketRef.current?.stop();
      }
      setLastError(describeError(err, pairing.pcName));
    },
    [pairing.pcName],
  );

  const refreshApprovals = useCallback(async () => {
    try {
      const { items } = await client.pendingApprovals();
      update((s) => setApprovals(s, items));
    } catch {
      // offline / old bridge: cards keep whatever the socket already delivered
    }
  }, [client, update]);

  /** Answer a card; the socket drops it on `approval.resolved`, the local drop covers a lost frame. */
  const resolveApproval = useCallback(
    async (id: string, choice: string, text?: string) => {
      await client.resolveApproval(id, choice, text);
      update((s) => dropApproval(s, id));
    },
    [client, update],
  );

  const refreshSessions = useCallback(async () => {
    if (!pairing.token) return;
    try {
      const page = await client.sessions({ limit: PAGE });
      update((s) => setSessions(s, page.items));
      setNextBefore(page.nextBefore);
      setLastError(null);
    } catch (err) {
      fail(err);
    }
  }, [client, pairing.token, update, fail]);

  const loadOlderSessions = useCallback(async () => {
    if (!pairing.token || nextBefore == null) return;
    try {
      const page = await client.sessions({ limit: PAGE, before: nextBefore });
      update((s) => setSessions(s, page.items, true));
      setNextBefore(page.nextBefore);
    } catch (err) {
      fail(err);
    }
  }, [client, pairing.token, nextBefore, update, fail]);

  const refreshHealth = useCallback(async () => {
    try {
      const h = await client.health();
      setHealth(h);
      void learnAddresses(h.hub.addresses);
      return h;
    } catch (err) {
      setHealth(null);
      fail(err);
      return null;
    }
  }, [client, fail, learnAddresses]);

  const syncSession = useCallback(
    async (sessionId: string) => {
      const have = mirrorRef.current.messages[sessionId];
      const after = have?.length ? have[have.length - 1]!.id : 0;
      const page = await client.messages(sessionId, after ? { after, limit: 1000 } : { limit: 200 });
      update((s) => setMessages(s, sessionId, page.messages, page.status));
    },
    [client, update],
  );

  const openSession = useCallback(
    async (sessionId: string) => {
      openSessions.current.add(sessionId);
      try {
        if (!mirrorRef.current.sessions.some((x) => x.id === sessionId)) {
          const s = await client.session(sessionId);
          update((m) => upsertSession(m, s));
        }
        await syncSession(sessionId);
        setLastError(null);
      } catch (err) {
        fail(err);
      }
    },
    [client, syncSession, update, fail],
  );

  const closeSession = useCallback((sessionId: string) => {
    openSessions.current.delete(sessionId);
  }, []);

  // Live socket — one per pairing + active address.
  useEffect(() => {
    if (!pairing.token || !baseUrl) return;
    setRevoked(false);
    const sock = new BridgeSocket({
      baseUrl,
      token: pairing.token,
      getSince: () => mirrorRef.current.cursor,
      getPhoneTools: () => livePhoneTools.advertised(),
      onEvent: (ev) => {
        // MATE-A3: the PC's agent asks this phone for something (notification, question, timer, …).
        if (ev.type === 'phone.cmd') {
          livePhoneTools.route(ev, (frame) => sock.send(frame));
          return;
        }
        update((s) => applyEvent(s, ev));
        // The PC is reachable again: everything typed while it was away goes out, oldest first.
        if (ev.type === 'server.hello') void flushRef.current();
      },
      onState: setSocketState,
      // Android: route through the root-CA-verified OkHttp socket (platform WS ignores NSC).
      WebSocketImpl: pickBridgeWebSocket() ?? undefined,
    });
    socketRef.current = sock;
    sock.start();
    return () => {
      sock.stop();
      socketRef.current = null;
    };
  }, [baseUrl, pairing.token, update]);

  // Pick the best address at start-up (LAN beats Tailscale when both answer).
  useEffect(() => {
    if (ready && pairing.token) void reresolve();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, pairing.token]);

  // Every (re)connect: refresh the list, catch up open chats, and reload unanswered cards
  // (a prompt that arrived while the phone was away must still be tappable).
  useEffect(() => {
    if (socketState !== 'open') return;
    void refreshSessions();
    void refreshHealth();
    void refreshApprovals();
    for (const sid of openSessions.current) void syncSession(sid).catch(() => undefined);
  }, [socketState, refreshSessions, refreshHealth, syncSession, refreshApprovals]);

  // Socket dropped → maybe we changed networks: try every known address, then find out why (401 = revoked).
  useEffect(() => {
    if (socketState !== 'closed' || !pairing.token) return;
    const t = setTimeout(() => {
      void reresolve().then((best) => {
        if (!best || best === baseUrl) void client.sessions({ limit: 1 }).catch(fail);
      });
    }, 1200);
    return () => clearTimeout(t);
  }, [socketState, pairing.token, client, fail, reresolve, baseUrl]);

  // A message for an unknown session (e.g. a new chat just started) → refetch the list.
  useEffect(() => {
    if (!mirror.needsSessionRefresh) return;
    const t = setTimeout(() => void refreshSessions(), 300);
    return () => clearTimeout(t);
  }, [mirror.needsSessionRefresh, refreshSessions]);

  // The PC changed its dashboard theme → repaint without a restart. The id comes from
  // `status.snapshot` (fresh connect) or `theme.changed` (live); ThemeContext owns the mapping and
  // the «sync with PC» switch, and this is a no-op when the tree has no ThemeProvider (tests).
  const applyPcTheme = useThemeFromPC();
  useEffect(() => {
    if (mirror.theme) applyPcTheme(mirror.theme);
  }, [mirror.theme, applyPcTheme]);

  // Background notifications: preference + service lifecycle follow the pairing.
  useEffect(() => {
    void SecureStore.getItemAsync(BG_KEY).then((v) => setBgNotify(v !== '0'));
    void SecureStore.getItemAsync(VOICE_KEY).then((v) => setVoiceRepliesState(v === '1'));
    void SecureStore.getItemAsync(WAKE_KEY).then((v) => setWakeWordState(v === '1'));
    // The service draws reply cards with no React running: tell it what the user allows to be shown
    // (previews, app locks) before the first reply can arrive.
    void loadLockSettings().then(pushNotificationPrivacy);
    HermesBackground.setForeground(AppState.currentState === 'active');
  }, []);

  const setVoiceReplies = useCallback(async (on: boolean) => {
    await SecureStore.setItemAsync(VOICE_KEY, on ? '1' : '0');
    setVoiceRepliesState(on);
  }, []);

  const setWakeWord = useCallback(async (on: boolean) => {
    await SecureStore.setItemAsync(WAKE_KEY, on ? '1' : '0');
    setWakeWordState(on);
  }, []);

  useEffect(() => {
    if (!ready || !HermesBackground.available) return;
    if (!pairing.token || !backgroundNotify) {
      HermesBackground.stop();
      return;
    }
    const urls = mergeAddresses([baseUrl], pairing.addresses);
    // the service tries `urls` in this order; the address in use right now goes first
    const ordered = [baseUrl, ...urls.filter((u) => u !== baseUrl)].filter(Boolean);
    void ensureNotificationPermission().then(() =>
      HermesBackground.configure(ordered, pairing.token!, pairing.pcName ?? 'PC'),
    );
  }, [ready, pairing.token, pairing.addresses, pairing.pcName, baseUrl, backgroundNotify]);

  const setBackgroundNotify = useCallback(async (on: boolean) => {
    if (on) await ensureNotificationPermission();
    await SecureStore.setItemAsync(BG_KEY, on ? '1' : '0');
    setBgNotify(on);
  }, []);

  // Home-screen widget: while the app is open it pushes the same picture the background service
  // pushes from its own socket, so the tile follows whichever one is alive. The key keeps a
  // streamed frame (a live update that changes nothing here) from touching native storage.
  const widgetState = stateFromMirror(mirror, socketState === 'open', pairing.pcName ?? '');
  const widgetKey = `${widgetState.working}|${widgetState.lastAt}|${widgetState.connected}|${widgetState.known}|${widgetState.pcName}`;
  useEffect(() => {
    if (!HermesWidget.available) return;
    HermesWidget.setState(widgetState);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [widgetKey]);

  useEffect(() => {
    const sub = AppState.addEventListener('change', (st) => {
      HermesBackground.setForeground(st === 'active');
      if (st !== 'active') return;
      // «N мин назад» on the home screen went stale while the app was away.
      HermesWidget.refresh();
      // Back in the app: networks may have changed (home Wi-Fi ↔ mobile + Tailscale).
      void reresolve().then(() => socketRef.current?.kick());
    });
    return () => sub.remove();
  }, [reresolve]);

  const completePairing = useCallback(
    async (pairedUrl: string, res: PairCompleteResponse) => {
      const p: Pairing = {
        baseUrl: pairedUrl,
        addresses: mergeAddresses(res.hub.addresses, [pairedUrl]),
        token: res.deviceToken,
        deviceId: res.deviceId,
        pcName: res.hub.displayName,
        hubId: res.hub.hubId,
      };
      const state = await saveHub(deviceKV, p, true);
      applyHubs(state.hubs);
      const record = state.hubs.find((h) => h.key === hubKeyFor(p)) ?? null;
      await adopt(record);
      setActiveUrl(pairedUrl); // proven reachable right now
    },
    [applyHubs, adopt],
  );

  const switchHub = useCallback(
    async (key: string) => {
      if (key === activeKeyRef.current) return;
      const record = hubsRef.current.find((h) => h.key === key);
      if (!record) return;
      // A half-written entry (token gone) must not become the active PC.
      if (!(await loadHub(deviceKV, record))?.token) return;
      const state = await setActiveHub(deviceKV, { hubs: hubsRef.current, active: activeKeyRef.current }, key);
      applyHubs(state.hubs);
      await adopt(record);
    },
    [applyHubs, adopt],
  );

  const renameHub = useCallback(
    async (key: string, name: string | null) => {
      const state = await renameStoredHub(deviceKV, { hubs: hubsRef.current, active: activeKeyRef.current }, key, name);
      applyHubs(state.hubs);
      if (key === activeKeyRef.current) {
        const next = { ...pairingRef.current, pcName: name?.trim() || null };
        pairingRef.current = next;
        setPairing(next);
      }
    },
    [applyHubs],
  );

  const removeHub = useCallback(
    async (key: string): Promise<boolean> => {
      const record = hubsRef.current.find((h) => h.key === key);
      const p = record ? await loadHub(deviceKV, record) : null;
      // Best effort: revoke on that PC so a copied token is useless; offline PCs keep it until re-pair.
      if (p?.token) {
        const c = new BridgeClient({ baseUrl: p.addresses[0] ?? p.baseUrl, token: p.token });
        await c.revokeSelf().catch(() => undefined);
      }
      const state = await forgetHub(deviceKV, { hubs: hubsRef.current, active: activeKeyRef.current }, key);
      applyHubs(state.hubs);
      // A forgotten PC takes its undelivered messages with it — nothing is resurrected on a re-pair.
      void clearMessageQueue(key).catch(() => undefined);
      if (key === activeKeyRef.current) {
        const next = state.hubs.find((h) => h.key === state.active) ?? null;
        await adopt(next);
        if (!next) HermesBackground.stop();
      }
      return state.hubs.length > 0;
    },
    [applyHubs, adopt],
  );

  const unpair = useCallback(async (): Promise<boolean> => {
    const key = activeKeyRef.current;
    if (!key) return false;
    return removeHub(key);
  }, [removeHub]);

  const newChat = useCallback(
    async (project?: string) => {
      try {
        return (await client.newChat(resolveChatProject(project, projectRef.current))).chatId;
      } catch (err) {
        // 404 PROJECT_NOT_FOUND: the folder is gone on that PC. Drop the context now, so the next
        // «New chat» starts plain instead of failing the same way; the screen says why.
        if (isStaleProjectError(err)) setCurrentProject(null);
        throw err;
      }
    },
    [client, setCurrentProject],
  );

  /** One delivery attempt. "Offline" is decided here so the queue can keep the order intact. */
  const deliverItem = useCallback(
    async (item: QueueItem): Promise<DeliveryResult> => {
      try {
        if (item.sessionId) {
          await client.sendToSession(item.sessionId, item.text, item.clientMessageId, item.attachments ?? [], voiceReplies);
        } else if (item.chatId) {
          await client.send(item.chatId, item.text, item.clientMessageId, item.attachments ?? [], voiceReplies);
        } else {
          return { ok: false, offline: false, error: 'Nothing to send to' };
        }
        return { ok: true };
      } catch (err) {
        if (isBridgeError(err) && err.unauthorized) fail(err);
        const network = isBridgeError(err) && (err.code === 'UNREACHABLE' || err.code === 'TIMEOUT');
        const files = item.attachments ?? [];
        if (network && !files.length) return { ok: false, offline: true };
        // With files the transport can fail before any network I/O (unreadable uri, bad part) and the
        // cached copy may be gone after a restart: such a message is not re-queued blind, it asks.
        if (network && files.length) {
          const why = (err as Error).message;
          console.warn('[hermes] upload failed', why, files.map((f) => f.uri));
          return { ok: false, offline: false, error: `Upload failed (${why})` };
        }
        return { ok: false, offline: false, error: describeError(err, pairing.pcName) };
      }
    },
    [client, fail, pairing.pcName, voiceReplies],
  );

  /**
   * Deliver everything waiting, strictly in creation order. Runs on every `server.hello` and right
   * after a send; the same `clientMessageId` rides every attempt, so a message the PC already took is
   * dropped there instead of being doubled. Keeps draining while new messages arrive mid-pass.
   */
  const runFlush = useCallback(async () => {
    if (!queueReady.current || !activeKeyRef.current) return;
    if (flushing.current) {
      flushAgain.current = true; // the running pass re-reads the queue before it ends
      return;
    }
    flushing.current = true;
    try {
      do {
        flushAgain.current = false;
        const out = await flushQueue(mirrorRef.current.outbox, deliverItem, (id, state, error) =>
          update((s) => markOutbox(s, id, state, error)),
        );
        // The PC went away in the middle: keep this message and everything after it, in order.
        if (out.halted) break;
      } while (flushAgain.current || mirrorRef.current.outbox.some((o) => o.state === 'queued'));
    } finally {
      flushing.current = false;
    }
  }, [deliverItem, update]);
  flushRef.current = runFlush;

  /**
   * «Unlock to send»: the switches are re-read on every message, so turning the lock on in Settings
   * applies to the very next send. Only user-initiated sends go through here — a message already in
   * the outbox (retry, reconnect flush) was confirmed when it was typed and is not asked again.
   */
  const confirmSend = useCallback(async (): Promise<boolean> => {
    const settings = await loadLockSettings();
    return gateSend(settings, await readDeviceAuth(), (message) => unlock(true, message));
  }, []);

  const send = useCallback(
    async (target: SendTarget, text: string, attachments: Attachment[] = []) => {
      const t = text.trim();
      if (!t && !attachments.length) return;
      const id = newClientMessageId();
      const sessionId = target.sessionId ?? null;
      const chatId = sessionId ? null : (target.chatId ?? null);
      // Every send goes through the queue: the PC is away → it waits there («Ждёт ПК»), online → the
      // flush delivers it now, behind anything that was typed earlier. One code path, one order.
      update((s) => enqueue(s, { clientMessageId: id, chatId, sessionId, text: t, attachments, state: 'queued' }));
      // The switch rides every message: a chat the user turned voice on for speaks without the PC
      // having to remember anything, and turning it off silences the next turn.
      if (connection === 'online') await runFlush();
    },
    [update, connection, runFlush],
  );

  const retry = useCallback(
    async (id: string) => {
      const item = mirrorRef.current.outbox.find((o) => o.clientMessageId === id);
      if (!item) return;
      // Back in line; the flush reuses the same clientMessageId, so a message that did land is not doubled.
      update((s) => markOutbox(s, id, 'queued'));
      if (connection === 'online') await runFlush();
    },
    [update, connection, runFlush],
  );

  const discard = useCallback((id: string) => update((s) => dropOutbox(s, id)), [update]);

  const resolveChat = useCallback(
    async (chatId: string, timeoutMs = 90_000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const known = mirrorRef.current.sessions.find((s) => s.chatId === chatId && s.source === 'phone');
        if (known) return known;
        try {
          const r = await client.chatSession(chatId);
          if (r.sessionId) {
            const s = await client.session(r.sessionId);
            update((m) => upsertSession(m, s));
            return s;
          }
        } catch {
          /* keep polling */
        }
        await new Promise((res) => setTimeout(res, 1500));
      }
      return null;
    },
    [client, update],
  );

  // Persist the queue of the active PC. Skipped until the durable store has been read back: during
  // start-up the mirror is empty and must not wipe what the previous run left behind.
  useEffect(() => {
    const key = activeKeyRef.current;
    if (!queueReady.current || !key) return;
    void saveMessageQueue(key, mirror.outbox).catch(() => undefined);
  }, [mirror.outbox]);

  // One flush per transition into "online": covers a hello that arrived before the queue was hydrated
  // (start-up, hub switch) without retrying a dead PC in a hot loop.
  const flushOnConnect = useRef<Connection | null>(null);
  useEffect(() => {
    if (connection !== 'online') {
      flushOnConnect.current = connection;
      return;
    }
    if (flushOnConnect.current === 'online') return;
    flushOnConnect.current = 'online';
    void flushRef.current();
  }, [connection]);

  const value: BridgeApi = {
    ready,
    pairing,
    hubs,
    activeHubKey: activeKey,
    activeUrl: baseUrl,
    activeKind: baseUrl ? addressKind(baseUrl) : null,
    connection,
    health,
    lastError,
    mirror,
    hasMoreSessions: nextBefore != null,
    client,
    completePairing,
    switchHub,
    renameHub,
    removeHub,
    unpair,
    refreshSessions,
    refreshApprovals,
    resolveApproval,
    loadOlderSessions,
    refreshHealth,
    openSession,
    closeSession,
    newChat,
    currentProject,
    setCurrentProject,
    send,
    confirmSend,
    retry,
    discard,
    resolveChat,
    reresolve,
    backgroundNotify,
    backgroundAvailable: HermesBackground.available,
    setBackgroundNotify,
    voiceReplies,
    setVoiceReplies,
    wakeWord,
    setWakeWord,
  };
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useBridge(): BridgeApi {
  const v = useContext(Ctx);
  if (!v) throw new Error('useBridge must be used inside <BridgeProvider>');
  return v;
}

export function appVersion(): string {
  return Constants.expoConfig?.version ?? '0.0.0';
}
