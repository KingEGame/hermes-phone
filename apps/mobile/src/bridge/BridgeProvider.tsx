/**
 * One provider for the whole app: pairing, live socket, mirrored sessions/messages, outbox.
 */
import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { AppState, PermissionsAndroid, Platform } from 'react-native';
import * as SecureStore from 'expo-secure-store';
import { HermesBackground } from '../../modules/hermes-background';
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
  setSessions,
  upsertSession,
  type MirrorState,
} from './mirror';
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
import { BridgeSocket, type SocketState } from './socket';
import { pickBridgeWebSocket } from './nativeSocket';
import type { Attachment, Health, PairCompleteResponse, Session } from './types';
import { describeError } from './errors';
import { addressKind, mergeAddresses, pickBest, type AddressKind } from './network';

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
  send: (target: SendTarget, text: string, attachments?: Attachment[]) => Promise<void>;
  retry: (clientMessageId: string) => Promise<void>;
  discard: (clientMessageId: string) => void;
  /** Background "Hermes replied" notifications while the app is closed (Android foreground service). */
  backgroundNotify: boolean;
  backgroundAvailable: boolean;
  setBackgroundNotify: (on: boolean) => Promise<void>;
  /** Ask the PC to speak its replies ("answer with voice"); off by default. */
  voiceReplies: boolean;
  setVoiceReplies: (on: boolean) => Promise<void>;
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
  const mirrorRef = useRef<MirrorState>(emptyMirror);
  const openSessions = useRef(new Set<string>());
  const socketRef = useRef<BridgeSocket | null>(null);
  const hubsRef = useRef<HubRecord[]>([]);
  const activeKeyRef = useRef<string | null>(null);

  const update = useCallback((fn: (s: MirrorState) => MirrorState) => {
    setMirror((prev) => {
      const next = fn(prev);
      mirrorRef.current = next;
      return next;
    });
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

  /**
   * Bring the app onto one hub: its pairing drives the client/socket, and everything that belonged to
   * the previous PC (mirror, session cursor, health, cards) is dropped — two PCs never share history.
   */
  const adopt = useCallback(
    async (record: HubRecord | null) => {
      const p = record ? await loadHub(deviceKV, record) : null;
      mirrorRef.current = emptyMirror;
      setMirror(emptyMirror);
      openSessions.current.clear();
      setNextBefore(null);
      setHealth(null);
      setLastError(null);
      setRevoked(false);
      applyActiveKey(record?.key ?? null);
      const next = p ?? blankPairing();
      pairingRef.current = next;
      setPairing(next);
      setActiveUrl(p ? p.addresses[0] ?? p.baseUrl : '');
    },
    [applyActiveKey],
  );

  useEffect(() => {
    void (async () => {
      const state = await loadHubState(deviceKV);
      applyHubs(state.hubs);
      const record = state.hubs.find((h) => h.key === state.active) ?? state.hubs[0] ?? null;
      const p = record ? await loadHub(deviceKV, record) : null;
      applyActiveKey(record?.key ?? null);
      const next = p ?? blankPairing();
      pairingRef.current = next;
      setPairing(next);
      setActiveUrl(p ? p.addresses[0] ?? p.baseUrl : '');
      setReady(true);
    })();
  }, [applyHubs, applyActiveKey]);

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
      onEvent: (ev) => update((s) => applyEvent(s, ev)),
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

  // Background notifications: preference + service lifecycle follow the pairing.
  useEffect(() => {
    void SecureStore.getItemAsync(BG_KEY).then((v) => setBgNotify(v !== '0'));
    void SecureStore.getItemAsync(VOICE_KEY).then((v) => setVoiceRepliesState(v === '1'));
    HermesBackground.setForeground(AppState.currentState === 'active');
  }, []);

  const setVoiceReplies = useCallback(async (on: boolean) => {
    await SecureStore.setItemAsync(VOICE_KEY, on ? '1' : '0');
    setVoiceRepliesState(on);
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

  useEffect(() => {
    const sub = AppState.addEventListener('change', (st) => {
      HermesBackground.setForeground(st === 'active');
      if (st !== 'active') return;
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

  const newChat = useCallback(async (project?: string) => (await client.newChat(project)).chatId, [client]);

  const deliver = useCallback(
    async (target: SendTarget, text: string, id: string, files: Attachment[] = [], voice?: boolean) => {
      try {
        if (target.sessionId) await client.sendToSession(target.sessionId, text, id, files, voice);
        else if (target.chatId) await client.send(target.chatId, text, id, files, voice);
        else throw new Error('Nothing to send to');
        update((s) => markOutbox(s, id, 'sent'));
      } catch (err) {
        const why = describeError(err, pairing.pcName);
        // With files the transport can fail before any network I/O (unreadable uri, bad part):
        // show the raw reason instead of a misleading "can't reach the PC".
        const raw = files.length && isBridgeError(err) && err.code === 'UNREACHABLE' ? ` (${err.message})` : '';
        if (raw) console.warn('[hermes] upload failed', (err as Error).message, files.map((f) => f.uri));
        update((s) => markOutbox(s, id, 'failed', files.length && raw ? `Upload failed${raw}` : why));
        if (isBridgeError(err) && err.unauthorized) fail(err);
      }
    },
    [client, update, pairing.pcName, fail],
  );

  const send = useCallback(
    async (target: SendTarget, text: string, attachments: Attachment[] = []) => {
      const t = text.trim();
      if (!t && !attachments.length) return;
      const id = newClientMessageId();
      const sessionId = target.sessionId ?? null;
      const chatId = sessionId ? null : (target.chatId ?? null);
      update((s) => enqueue(s, { clientMessageId: id, chatId, sessionId, text: t, attachments }));
      // The switch rides every message: a chat the user turned voice on for speaks without the PC
      // having to remember anything, and turning it off silences the next turn.
      await deliver({ sessionId, chatId }, t, id, attachments, voiceReplies);
    },
    [update, deliver, voiceReplies],
  );

  const retry = useCallback(
    async (id: string) => {
      const item = mirrorRef.current.outbox.find((o) => o.clientMessageId === id);
      if (!item) return;
      update((s) =>
        enqueue(s, {
          clientMessageId: id,
          chatId: item.chatId,
          sessionId: item.sessionId,
          text: item.text,
          attachments: item.attachments,
        }),
      );
      // same id → Gateway drops it if the first try landed
      await deliver({ sessionId: item.sessionId, chatId: item.chatId }, item.text, id, item.attachments ?? [], voiceReplies);
    },
    [update, deliver, voiceReplies],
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

  const connection: Connection = !pairing.token
    ? 'unpaired'
    : revoked
      ? 'revoked'
      : socketState === 'open'
        ? 'online'
        : socketState === 'closed'
          ? 'offline'
          : 'connecting';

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
    send,
    retry,
    discard,
    resolveChat,
    reresolve,
    backgroundNotify,
    backgroundAvailable: HermesBackground.available,
    setBackgroundNotify,
    voiceReplies,
    setVoiceReplies,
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
