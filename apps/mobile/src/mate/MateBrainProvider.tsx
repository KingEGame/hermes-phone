/**
 * React wiring of the phone's own Mate (MATE-L1): owns ONE `LlamaEngine` + `MateBrain`, the model download, the facts
 * cache and the offline outbox, and gives the Mate panel a few plain values. Every decision is in the pure modules
 * next to this file; this one only connects them to the bridge, the speaker and AppState.
 *
 * Memory: the model (≈1 GB mapped) is loaded only while the owner has "Разговор на телефоне" switched on, and released
 * five minutes after the app goes to the background — the phone also runs the node's microphone and presence model.
 */
import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { AppState } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useBridge } from '../bridge/BridgeProvider';
import type { LocalModelFile } from '../bridge/types';
import { describeError } from '../bridge/errors';
import { MateBrain, type TurnResult } from './brain';
import { FactsCache } from './facts';
import { LlamaEngine } from './llm.device';
import { DownloadError, chooseModel, downloadModel, isCurrent, type ModelStatus } from './models';
import { deviceModelIO, installedModel, modelFile, removeModel } from './models.device';
import { MateOutbox } from './outbox';
import { bridgePcPort } from './pcPort';
import { newPcReplies, pcReplyToSpeech } from './pcReply';
import { KEYS, asyncStore, speakLocal } from './store.device';
import type { EngineState } from './llm';

export interface MateBrainApi {
  ready: boolean;
  /** The owner's switch: the phone answers by itself. */
  enabled: boolean;
  setEnabled: (on: boolean) => Promise<void>;
  engine: EngineState;
  model: ModelStatus;
  /** Ask the PC what it offers (and whether the phone's copy is current). */
  refreshModels: () => Promise<void>;
  download: () => void;
  cancelDownload: () => void;
  deleteModel: () => Promise<void>;
  /** Run one utterance (typed or dictated) through the brain; it speaks the answer aloud. */
  say: (utterance: string) => Promise<TurnResult | null>;
  busy: boolean;
  lastTurn: TurnResult | null;
  /** Items waiting for the PC. */
  queued: number;
  factsCount: number;
  online: boolean;
  /** One line of what went wrong, if anything. */
  error: string | null;
}

const Ctx = createContext<MateBrainApi | null>(null);
const UNLOAD_AFTER_MS = 5 * 60_000;

export function MateBrainProvider({ children }: { children: React.ReactNode }) {
  const bridge = useBridge();
  const [ready, setReady] = useState(false);
  const [enabled, setEnabledState] = useState(false);
  const [engineState, setEngineState] = useState<EngineState>('unloaded');
  const [model, setModel] = useState<ModelStatus>({ kind: 'none' });
  const [busy, setBusy] = useState(false);
  const [lastTurn, setLastTurn] = useState<TurnResult | null>(null);
  const [queued, setQueued] = useState(0);
  const [factsCount, setFactsCount] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [mateChat, setMateChat] = useState<string | null>(null);

  const online = bridge.connection === 'online';
  const clientRef = useRef(bridge.client);
  clientRef.current = bridge.client;
  const onlineRef = useRef(online);
  onlineRef.current = online;
  const hubKeyRef = useRef(bridge.activeHubKey);
  hubKeyRef.current = bridge.activeHubKey;
  const modelNameRef = useRef<string | null>(null);
  const downloadAbort = useRef<AbortController | null>(null);

  const parts = useMemo(() => {
    const engine = new LlamaEngine();
    const outbox = new MateOutbox(asyncStore(KEYS.outbox));
    const facts = new FactsCache(asyncStore(KEYS.facts));
    const port = bridgePcPort({
      client: () => clientRef.current,
      online: () => onlineRef.current,
      chat: {
        get: async () => AsyncStorage.getItem(`${KEYS.chat}:${hubKeyRef.current ?? ''}`),
        set: async (id) => {
          const key = `${KEYS.chat}:${hubKeyRef.current ?? ''}`;
          if (id) await AsyncStorage.setItem(key, id);
          else await AsyncStorage.removeItem(key);
          setMateChat(id);
        },
      },
    });
    const brain = new MateBrain({ engine, port, outbox, speak: (t) => void speakLocal(t) });
    return { engine, outbox, facts, brain };
  }, []);

  const recount = useCallback(async () => setQueued(await parts.outbox.size()), [parts]);

  // ── startup: the switch, the installed model, the cached facts ───────────────────────────────
  useEffect(() => {
    let alive = true;
    (async () => {
      const [on, name, cached] = await Promise.all([
        AsyncStorage.getItem(KEYS.enabled).catch(() => null),
        AsyncStorage.getItem(KEYS.model).catch(() => null),
        parts.facts.get(),
      ]);
      if (!alive) return;
      modelNameRef.current = name;
      setEnabledState(on === '1');
      parts.brain.setFacts(cached);
      setFactsCount(cached.length);
      const have = installedModel(name);
      setModel(have ? { kind: 'ready', name: have.name, size: have.size } : { kind: 'none' });
      await recount();
      setReady(true);
    })().catch(() => setReady(true));
    return () => {
      alive = false;
    };
  }, [parts, recount]);

  // ── the engine follows the switch and the app's visibility ───────────────────────────────────
  const loadEngine = useCallback(async () => {
    const name = modelNameRef.current;
    if (!name || !installedModel(name)) return;
    setEngineState('loading');
    try {
      await parts.engine.load(modelFile(name).uri);
      setError(null);
    } catch (err) {
      setError(`Не удалось загрузить модель: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setEngineState(parts.engine.state());
    }
  }, [parts]);

  useEffect(() => {
    if (!ready || !enabled || model.kind !== 'ready') {
      if (parts.engine.state() === 'ready') void parts.engine.unload().then(() => setEngineState('unloaded'));
      return;
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    void loadEngine();
    const sub = AppState.addEventListener('change', (s) => {
      if (s === 'active') {
        if (timer) clearTimeout(timer);
        timer = null;
        if (parts.engine.state() !== 'ready') void loadEngine();
      } else if (!timer) {
        timer = setTimeout(() => void parts.engine.unload().then(() => setEngineState('unloaded')), UNLOAD_AFTER_MS);
      }
    });
    return () => {
      sub.remove();
      if (timer) clearTimeout(timer);
    };
  }, [ready, enabled, model.kind, parts, loadEngine]);

  // ── the PC side: facts and the queue, every time the link comes up ───────────────────────────
  useEffect(() => {
    if (!ready || !enabled || !online) return;
    let alive = true;
    (async () => {
      const r = await parts.facts.refresh(() => clientRef.current.memoryUser(40));
      if (!alive) return;
      if (r.changed) {
        parts.brain.setFacts(r.facts);
        setFactsCount(r.facts.length);
      }
      await parts.brain.flushOutbox();
      await recount();
    })().catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [ready, enabled, online, parts, recount, bridge.activeHubKey]);

  // ── what the PC answers in the Mate chat is read out ─────────────────────────────────────────
  useEffect(() => {
    if (!ready || !enabled || !online) return;
    let alive = true;
    AsyncStorage.getItem(`${KEYS.chat}:${bridge.activeHubKey ?? ''}`).then((id) => alive && setMateChat(id)).catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [ready, enabled, online, bridge.activeHubKey]);

  const [mateSession, setMateSession] = useState<string | null>(null);
  const spokenUpTo = useRef<number | null>(null);
  useEffect(() => {
    setMateSession(null);
    spokenUpTo.current = null;
    if (!ready || !enabled || !online || !mateChat) return;
    let alive = true;
    void bridge.resolveChat(mateChat, 2000).then((s) => {
      if (!alive || !s) return;
      setMateSession(s.id);
      void bridge.openSession(s.id).catch(() => undefined);
    });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, enabled, online, mateChat]);

  const lines = mateSession ? bridge.mirror.messages[mateSession] : undefined;
  useEffect(() => {
    if (!lines) return;
    const top = lines.reduce((m, l) => Math.max(m, l.id), 0);
    // First look at this session: everything already there is history, not news.
    if (spokenUpTo.current === null) {
      spokenUpTo.current = top;
      return;
    }
    const fresh = newPcReplies(lines, spokenUpTo.current);
    spokenUpTo.current = Math.max(spokenUpTo.current, top);
    for (const l of fresh) {
      const line = pcReplyToSpeech(l.content);
      if (!line) continue;
      parts.brain.notePcResult(line);
      speakLocal(line);
    }
  }, [lines, parts]);

  // ── API ──────────────────────────────────────────────────────────────────────────────────────
  const setEnabled = useCallback(async (on: boolean) => {
    setEnabledState(on);
    await AsyncStorage.setItem(KEYS.enabled, on ? '1' : '0').catch(() => undefined);
  }, []);

  const refreshModels = useCallback(async () => {
    if (!onlineRef.current) {
      setError('Нет связи с ПК: список моделей недоступен.');
      return;
    }
    try {
      const list = await clientRef.current.localModels();
      const pick = chooseModel(list.items);
      const have = installedModel(modelNameRef.current, true);
      if (pick && have && isCurrent(have, pick)) setModel({ kind: 'ready', name: have.name, size: have.size });
      else if (pick) setModel({ kind: 'offered', file: pick });
      else if (!have) setModel({ kind: 'none' });
      setError(null);
    } catch (err) {
      setError(describeError(err, bridge.pairing.pcName));
    }
  }, [bridge.pairing.pcName]);

  const download = useCallback(() => {
    if (model.kind !== 'offered' || downloadAbort.current) return;
    const file: LocalModelFile = model.file;
    const ctrl = new AbortController();
    downloadAbort.current = ctrl;
    setError(null);
    setModel({ kind: 'downloading', file, got: 0 });
    void (async () => {
      try {
        await downloadModel(file, deviceModelIO(clientRef.current, file), {
          signal: ctrl.signal,
          onProgress: (got) => setModel({ kind: 'downloading', file, got }),
        });
        modelNameRef.current = file.name;
        await AsyncStorage.setItem(KEYS.model, file.name);
        setModel({ kind: 'ready', name: file.name, size: file.size });
      } catch (err) {
        const msg = err instanceof DownloadError ? err.message : describeError(err, bridge.pairing.pcName);
        setModel({ kind: 'offered', file });
        if (!(err instanceof DownloadError && err.code === 'aborted')) setError(msg);
      } finally {
        downloadAbort.current = null;
      }
    })();
  }, [model, bridge.pairing.pcName]);

  const cancelDownload = useCallback(() => downloadAbort.current?.abort(), []);

  const deleteModel = useCallback(async () => {
    await parts.engine.unload();
    setEngineState('unloaded');
    const name = modelNameRef.current;
    if (name) removeModel(name);
    modelNameRef.current = null;
    await AsyncStorage.removeItem(KEYS.model).catch(() => undefined);
    setModel({ kind: 'none' });
  }, [parts]);

  const say = useCallback(
    async (utterance: string) => {
      if (!utterance.trim()) return null;
      setBusy(true);
      try {
        const r = await parts.brain.turn(utterance);
        setLastTurn(r);
        await recount();
        return r;
      } finally {
        setBusy(false);
      }
    },
    [parts, recount],
  );

  const value = useMemo<MateBrainApi>(
    () => ({ ready, enabled, setEnabled, engine: engineState, model, refreshModels, download, cancelDownload, deleteModel, say, busy, lastTurn, queued, factsCount, online, error }),
    [ready, enabled, setEnabled, engineState, model, refreshModels, download, cancelDownload, deleteModel, say, busy, lastTurn, queued, factsCount, online, error],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useMateBrain(): MateBrainApi {
  const v = useContext(Ctx);
  if (!v) throw new Error('useMateBrain must be used inside <MateBrainProvider>');
  return v;
}
