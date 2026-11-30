/**
 * The node channel as a pure state machine: connect → `node.hello` → `gw.hello` → config → live (§2–§4).
 *
 * No React, no native calls: the socket, the clock, the token source, the outbox and the config cache are
 * injected, so `channel.test.ts` drives it with a fake socket and a fake clock. What it owns:
 *
 *  - link state (`stopped | connecting | live | offline | repair | disabled | incompatible`) — "offline" is the
 *    120 s-without-a-frame rule of §4.1, not a closed socket: a reconnect inside the window is invisible;
 *  - reconnect: 1 s → 20 s with jitter, immediate on `kick()` (foreground / network change) and on close 1012;
 *    close 4001 re-reads the token, retries after 2 s, and stops with "re-pair" after three failures in a row
 *    with an unchanged token (§2.3); 4003 stops at once; 4010 waits long; 4400 stops;
 *  - skew (§4.2): the sample with the smallest RTT of the last 10;
 *  - the outbox: write-before-send, `replay:true`, cumulative acks (§4.4);
 *  - config: per-key apply, stop sensors before the ack, `node.config.get` when a `pong` disagrees (§3.4);
 *  - dispatch to `NodeEvents`: stale and out-of-order `express` dropped, `pet.speak` timing, asks/tells,
 *    `ask.close`, dedupe by frame id (last 256).
 *
 * Phase 1 has no sensors: `SensorControl` defaults to "all off" and exists so that "stop before ack" and
 * "stop on 4003/4010/offline" are real, tested rules the day Phase 2 turns one on. There is no mic or camera
 * code anywhere in this app's node layer.
 */
import { applyConfig, defaultNodeConfig, type ConfigStore } from './configCache';
import { createNodeEvents, type LinkInfo, type LinkKind, type NodeEvents } from './events';
import { TOPIC_ANSWER, TOPIC_EVENT, type NodeOutbox } from './outbox';
import {
  ASK_CLOSE_REASONS,
  CLOSE,
  CONSENT_KEYS,
  HEARTBEAT_S,
  PROTOCOL_MIN,
  PROTOCOL_VERSION,
  SPEECH_STEP_MS,
  STALE_S,
  byeFrame,
  configAckFrame,
  configGetFrame,
  eventFrame,
  nodeHello,
  nodeLiveId,
  parseGatewayFrame,
  pingFrame,
  presenceLiveFrame,
  sensorsLiveFrame,
  type AskCloseReason,
  type AskPayload,
  type ConfigFrame,
  type ConsentKey,
  type EventFrame,
  type ExpressPayload,
  type Frame,
  type GwHello,
  type NodeConfig,
  type NodeEventPayload,
  type PetSpeakPayload,
  type PongFrame,
  type PresencePayload,
  type SensorsPayload,
  type TellPayload,
} from './protocol';

// ── injected world ──────────────────────────────────────────────────────
export type TimerHandle = unknown;

export interface Clock {
  now(): number;
  setTimeout(fn: () => void, ms: number): TimerHandle;
  clearTimeout(handle: TimerHandle): void;
  random(): number;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
  random: () => Math.random(),
};

/** The slice of a WebSocket the channel uses. The close code matters here (§3.8), unlike on the bridge socket. */
export interface ChannelSocket {
  send(text: string): void;
  close(): void;
  onopen: (() => void) | null;
  onmessage: ((text: string) => void) | null;
  onclose: ((code: number, reason: string) => void) | null;
  /** The native socket id (`HermesBackground.openSocket`): the microphone sends its frames on this socket natively. */
  nativeId?: number;
}

export type SocketFactory = (url: string) => ChannelSocket;

export interface SensorControl {
  /** The sensors that are actually running right now (a microphone that is still starting counts as running). */
  on(): Record<ConsentKey, boolean>;
  stop(names: ConsentKey[], why: string): Promise<void> | void;
  /**
   * A gateway frame arrived after the sensors were stopped for 65 s of silence (§6.2 rule 1): the sensors may be
   * wanted again. Not called after any other stop — consent, quiet hours and `audio.ctl` have their own way back.
   */
  resume?(): void;
}

const NO_SENSORS: SensorControl = {
  on: () => ({ mic: false, camera: false, sensors: false }),
  stop: () => undefined,
};

export interface ChannelDeps {
  nodeId: string;
  clock?: Clock;
  openSocket: SocketFactory;
  /** Address to dial for this attempt number (the provider rotates through the PC's addresses). Null = no hub. */
  url: (attempt: number) => string | null;
  /** The freshest token in the store; read again on every (re)connect (§2.3). */
  getToken: () => Promise<string | null>;
  outbox: NodeOutbox;
  config: ConfigStore;
  events?: NodeEvents;
  device?: { appVersion?: string; build?: number; display?: { w: number; h: number; density: number; fps_max: number } };
  /** Capabilities beyond the Phase 1 three that this build really has (`mic` when the native microphone exists). */
  extraCapabilities?: readonly string[];
  sensors?: SensorControl;
  /** Metadata only: topic, id, state, close codes. Never message text, never a token. */
  log?: (line: string) => void;
}

// ── tunables ────────────────────────────────────────────────────────────
export const BACKOFF_MIN_MS = 1_000;
export const BACKOFF_MAX_MS = 20_000;
export const AUTH_RETRY_MS = 2_000;
export const AUTH_FAILURES_BEFORE_REPAIR = 3;
export const HELLO_REPLY_TIMEOUT_MS = 10_000;
export const DISABLED_RETRY_MS = 5 * 60_000;
export const RATE_LIMIT_RETRY_MS = 60_000;
export const CONFIG_GET_MIN_GAP_MS = 10_000;
export const SKEW_ALERT_MS = 5_000;
export const SKEW_SAMPLES = 10;
export const DEDUPE_SIZE = 256;
/** §6.2 rule 1: no frame at all from the gateway (pong included) for this long and the microphone is released. */
export const SENSOR_SILENCE_MS = 65_000;
const SPEECH_GRACE_MS = 2_000;

interface OpenAsk {
  questionId: string;
  options: string[];
  /** Gateway clock. */
  expiresMs: number;
  timer: TimerHandle | null;
}

export type AnswerResult = { ok: true } | { ok: false; reason: 'unknown' | 'expired' | 'invalid' };

export class NodeChannel {
  private readonly clock: Clock;
  private readonly events: NodeEvents;
  private readonly log: (line: string) => void;
  private readonly sensors: SensorControl;

  private started = false;
  private kind: LinkKind = 'stopped';
  private since = 0;
  private reason: string | undefined;

  private sock: ChannelSocket | null = null;
  private connId = 0;
  private handshaken = false;
  private attempt = 0;
  private urlAttempt = 0;
  private helloSentAt = 0;
  private sessionId: string | undefined;
  private heartbeatS = HEARTBEAT_S;
  private staleS = STALE_S;
  private lastFrameAt = 0;

  private retryTimer: TimerHandle | null = null;
  private pingTimer: TimerHandle | null = null;
  private helloTimer: TimerHandle | null = null;
  private staleTimer: TimerHandle | null = null;
  private faceTimer: TimerHandle | null = null;
  private silenceTimer: TimerHandle | null = null;
  /** The sensors were stopped for 65 s of silence and a gateway frame has not come back yet. */
  private silentStopped = false;
  private features: LinkInfo['features'];

  private authFails = 0;
  private failedToken: string | null = null;

  private samples: Array<{ rtt: number; skew: number }> = [];
  private skewMs = 0;
  private rttMs: number | null = null;
  private skewAlerted = false;

  private config: NodeConfig = defaultNodeConfig();
  private configVersion = 0;
  private lastConfigGetAt = -Infinity;

  private lastBusId = 0;
  private face: { expression: string; appliedAt: number } | null = null;
  private seen = new Set<string>();
  private seenOrder: string[] = [];
  private asks = new Map<string, OpenAsk>();
  private answered = new Set<string>();

  private sentSeq = 0;
  /** The number in the id of the next live frame (not a protocol `seq`: live frames have none). */
  private liveSeq = 0;
  private replayUpTo = 0;
  private flushChain: Promise<void> = Promise.resolve();
  private inbox: Promise<void> = Promise.resolve();

  constructor(private readonly deps: ChannelDeps) {
    this.clock = deps.clock ?? systemClock;
    this.events = deps.events ?? createNodeEvents();
    this.log = deps.log ?? (() => undefined);
    this.sensors = deps.sensors ?? NO_SENSORS;
  }

  // ── public surface ────────────────────────────────────────────────────
  get nodeEvents(): NodeEvents {
    return this.events;
  }

  info(): LinkInfo {
    const info: LinkInfo = {
      kind: this.kind,
      sinceMs: this.since,
      reason: this.reason,
      sessionId: this.sessionId,
      skewMs: this.skewMs,
      rttMs: this.rttMs,
      configVersion: this.configVersion,
    };
    // Only a live session has features; a key that is not there must not show up as `undefined`.
    if (this.features && this.kind === 'live') info.features = this.features;
    return info;
  }

  /** The native id of the socket in use, when it has one and the handshake is done (the microphone's uplink). */
  nativeSocketId(): number | null {
    return this.sock && this.handshaken && typeof this.sock.nativeId === 'number' ? this.sock.nativeId : null;
  }

  /**
   * A frame of the gateway arrived that never reaches JS (the `tts.*` frames are played natively, MP-N16): the PC is
   * talking, so the 120 s "PC offline" rule and the 65 s sensor rule see it exactly like a pong. Only the live socket
   * counts (`socketId`, when the native side says which one it was), and nothing before the handshake.
   */
  touch(socketId?: number | null): void {
    if (!this.started || !this.handshaken || !this.sock) return;
    if (typeof socketId === 'number' && socketId !== this.sock.nativeId) return;
    this.lastFrameAt = this.clock.now();
    if (this.silentStopped) {
      this.silentStopped = false;
      this.armSilence();
      try {
        this.sensors.resume?.();
      } catch {
        this.log('sensor resume failed');
      }
    }
  }

  getConfig(): NodeConfig {
    return this.config;
  }

  /** The expression on screen as the gateway set it, `sinceMs` on the gateway clock (§3.7 `face`). */
  faceInfo(): { expression: string; sinceMs: number } | null {
    return this.face ? { expression: this.face.expression, sinceMs: this.face.appliedAt + this.skewMs } : null;
  }

  /** Gateway clock now (§4.2). */
  serverNow(): number {
    return this.clock.now() + this.skewMs;
  }

  openAskCount(): number {
    return this.asks.size;
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    const cached = await this.deps.config.load().catch(() => null);
    if (cached) {
      this.config = cached.config;
      this.configVersion = cached.version;
    }
    // Answers still waiting in the outbox must not make a re-sent ask pop up again after a restart.
    for (const r of await this.deps.outbox.after(0, 500).catch(() => [])) {
      const qid = (r.payload as { question_id?: unknown } | null)?.question_id;
      if (r.topic === TOPIC_ANSWER && typeof qid === 'string') this.answered.add(qid);
    }
    if (!this.started) return;
    this.lastFrameAt = this.clock.now();
    this.attempt = 0;
    this.urlAttempt = 0;
    this.authFails = 0;
    this.failedToken = null;
    this.silentStopped = false;
    this.setKind('connecting');
    this.armStale();
    await this.connect();
  }

  /** Deliberate stop (app exit, switch off): tell the gateway, close, go quiet. */
  stop(reason = 'app_exit'): void {
    if (!this.started) return;
    this.started = false;
    if (this.sock && this.handshaken) this.send(byeFrame(reason));
    this.detach();
    this.clearAllTimers();
    for (const a of this.asks.values()) if (a.timer) this.clock.clearTimeout(a.timer);
    this.asks.clear();
    this.face = null;
    this.events.face.emit({ type: 'calm', reason: 'stopped' });
    void this.stopSensors(CONSENT_KEYS.slice(), 'stopped');
    this.setKind('stopped');
  }

  /** App came to the foreground or the network changed: skip the backoff wait (§4.4). */
  kick(): void {
    if (!this.started) return;
    if (this.kind === 'incompatible') return;
    if (this.kind === 'repair') {
      void this.recheckRepair();
      return;
    }
    if (this.sock) {
      if (this.handshaken) this.sendPing(); // find out now whether the link survived the switch
      return;
    }
    this.attempt = 0;
    this.clearTimer('retryTimer');
    void this.connect();
  }

  /** Queue a node → gateway event: outbox first, then the wire (when live). */
  async emit(topic: string, payload: unknown): Promise<void> {
    const row = await this.deps.outbox.append(topic, payload, this.clock.now());
    if (row) void this.flush();
    else this.log(`outbox refused ${topic}`);
  }

  /**
   * One live presence frame (voice spec §5.2): no outbox, no ack, no replay, the latest wins — a stale label is worse
   * than none. False when it cannot go out now (link not live, or the gateway does not list `features.presence`).
   */
  sendPresence(payload: PresencePayload): boolean {
    if (this.kind !== 'live' || !this.sock || !this.handshaken) return false;
    if ((this.features?.presence ?? 0) < 1) return false;
    this.liveSeq += 1;
    this.send(presenceLiveFrame(nodeLiveId(this.deps.outbox.installId(), this.liveSeq), this.clock.now(), payload));
    return true;
  }

  /**
   * One live sensors frame (MATE-A4): labels and counts of the sensors the owner allowed, no outbox, no ack, no replay,
   * the latest wins. False when it cannot go out now: link not live, the gateway does not list `features.sensors`, or the
   * PC's own consent for sensors is off (nothing is sent to a PC that has not said yes — not even to be dropped there).
   */
  sendSensors(payload: SensorsPayload): boolean {
    if (this.kind !== 'live' || !this.sock || !this.handshaken) return false;
    if ((this.features?.sensors ?? 0) < 1) return false;
    if (this.getConfig().consent.sensors !== true) return false;
    this.liveSeq += 1;
    this.send(sensorsLiveFrame(nodeLiveId(this.deps.outbox.installId(), this.liveSeq), this.clock.now(), payload));
    return true;
  }

  /** The owner tapped an option (card or notification): writes the answer to the outbox, closes the card. */
  async answer(questionId: string, choice: string): Promise<AnswerResult> {
    const ask = this.asks.get(questionId);
    if (!ask) return { ok: false, reason: 'unknown' };
    if (this.serverNow() >= ask.expiresMs) {
      this.closeAsk(questionId, 'expired');
      return { ok: false, reason: 'expired' };
    }
    const idx = ask.options.indexOf(choice);
    if (idx < 0) return { ok: false, reason: 'invalid' };
    this.answered.add(questionId);
    await this.emit(TOPIC_ANSWER, { question_id: questionId, choice, option_index: idx, answered_ms: this.clock.now() });
    this.closeAsk(questionId, 'answered', choice);
    return { ok: true };
  }

  // ── state ─────────────────────────────────────────────────────────────
  private setKind(kind: LinkKind, reason?: string): void {
    if (this.kind === kind && this.reason === reason) return;
    if (this.kind !== kind) this.since = this.clock.now();
    this.kind = kind;
    this.reason = reason;
    this.log(`link ${kind}${reason ? ` (${reason})` : ''}`);
    this.events.link.emit(this.info());
  }

  private enterRepair(reason: string, token: string | null): void {
    this.failedToken = token;
    this.detach();
    this.clearTimer('retryTimer');
    this.clearTimer('pingTimer');
    this.clearTimer('helloTimer');
    this.clearTimer('staleTimer');
    this.dropFace('repair');
    void this.stopSensors(CONSENT_KEYS.slice(), reason);
    this.setKind('repair', reason);
  }

  private async recheckRepair(): Promise<void> {
    const token = await this.deps.getToken().catch(() => null);
    if (!this.started || this.kind !== 'repair') return;
    if (token && token !== this.failedToken) {
      this.authFails = 0;
      this.failedToken = null;
      this.attempt = 0;
      this.lastFrameAt = this.clock.now();
      this.setKind('connecting');
      this.armStale();
      void this.connect();
    }
  }

  private dropFace(reason: 'stale' | 'offline' | 'repair' | 'stopped'): void {
    this.clearTimer('faceTimer');
    this.face = null;
    this.events.face.emit({ type: 'calm', reason });
  }

  // ── connecting ────────────────────────────────────────────────────────
  private async connect(): Promise<void> {
    if (!this.started) return;
    this.clearTimer('retryTimer');
    this.detach();
    if (this.kind === 'disabled') {
      this.lastFrameAt = this.clock.now();
      this.setKind('connecting');
      this.armStale();
    }
    const id = ++this.connId;
    const url = this.deps.url(this.urlAttempt);
    if (!url) {
      this.scheduleRetry();
      return;
    }
    let token: string | null = null;
    try {
      token = await this.deps.getToken();
    } catch {
      token = null;
    }
    if (id !== this.connId || !this.started) return;
    if (!token) {
      this.enterRepair('no_token', null);
      return;
    }
    let ws: ChannelSocket;
    try {
      ws = this.deps.openSocket(url);
    } catch {
      this.scheduleRetry();
      return;
    }
    this.sock = ws;
    this.handshaken = false;
    ws.onopen = () => {
      if (id === this.connId) void this.onOpen(id, token!);
    };
    ws.onmessage = (text) => {
      if (id === this.connId) this.enqueue(id, text);
    };
    ws.onclose = (code, reason) => {
      if (id !== this.connId) return;
      this.sock = null;
      this.handshaken = false;
      this.onClosed(code, reason, token!);
    };
  }

  private async onOpen(id: number, token: string): Promise<void> {
    const stats = await this.deps.outbox.stats(this.clock.now());
    if (id !== this.connId || !this.sock) return;
    this.helloSentAt = this.clock.now();
    this.send(
      nodeHello({
        nodeId: this.deps.nodeId,
        installId: this.deps.outbox.installId(),
        token,
        appVersion: this.deps.device?.appVersion,
        build: this.deps.device?.build,
        display: this.deps.device?.display,
        configVersion: this.configVersion,
        outbox: { pending: stats.pending, last_seq: stats.lastSeq },
        clockMs: this.helloSentAt,
        extraCapabilities: this.deps.extraCapabilities,
      }),
    );
    this.clearTimer('helloTimer');
    this.helloTimer = this.clock.setTimeout(() => {
      if (id !== this.connId) return;
      this.log('no gw.hello in time');
      this.detach();
      this.scheduleRetry();
    }, HELLO_REPLY_TIMEOUT_MS);
  }

  private onClosed(code: number, reason: string, token: string): void {
    this.clearTimer('pingTimer');
    this.clearTimer('helloTimer');
    this.log(`closed ${code}${reason ? ` ${reason.slice(0, 40)}` : ''}`);
    if (!this.started) return;
    if (this.kind === 'live') this.setKind('connecting');
    switch (code) {
      case CLOSE.RESTARTING:
        this.attempt = 0;
        this.scheduleRetry(0);
        return;
      case CLOSE.UNAUTHORIZED: {
        this.authFails = token === this.failedToken ? this.authFails + 1 : 1;
        this.failedToken = token;
        if (this.authFails >= AUTH_FAILURES_BEFORE_REPAIR) {
          this.enterRepair('unauthorized', token);
          return;
        }
        this.scheduleRetry(AUTH_RETRY_MS);
        return;
      }
      case CLOSE.REVOKED:
        this.enterRepair('revoked', token);
        return;
      case CLOSE.NODE_DISABLED:
        this.dropFace('offline');
        void this.stopSensors(CONSENT_KEYS.slice(), 'node_disabled');
        this.clearTimer('staleTimer');
        this.setKind('disabled', 'node_disabled');
        this.scheduleRetry(DISABLED_RETRY_MS);
        return;
      case CLOSE.PROTOCOL_UNSUPPORTED:
        this.clearTimer('staleTimer');
        this.dropFace('offline');
        this.setKind('incompatible', 'protocol');
        return;
      case CLOSE.RATE_LIMITED:
        this.scheduleRetry(RATE_LIMIT_RETRY_MS);
        return;
      default:
        this.scheduleRetry();
    }
  }

  private scheduleRetry(delayMs?: number): void {
    if (!this.started) return;
    this.clearTimer('retryTimer');
    let delay: number;
    if (delayMs !== undefined) {
      delay = delayMs;
    } else {
      // Jitter: several clients share this PC; desync their retries (same shape as the bridge socket).
      delay = Math.min(BACKOFF_MAX_MS, BACKOFF_MIN_MS * 2 ** this.attempt) * (0.75 + this.clock.random() * 0.5);
      this.attempt += 1;
    }
    this.urlAttempt += 1;
    this.retryTimer = this.clock.setTimeout(() => {
      this.retryTimer = null;
      void this.connect();
    }, delay);
  }

  private detach(): void {
    this.connId += 1; // callbacks of the old socket are ignored from here on
    const ws = this.sock;
    this.sock = null;
    this.handshaken = false;
    if (!ws) return;
    ws.onopen = ws.onmessage = ws.onclose = null;
    try {
      ws.close();
    } catch {
      /* already gone */
    }
  }

  private send(frame: Frame): void {
    try {
      this.sock?.send(JSON.stringify(frame));
    } catch {
      /* the close event follows */
    }
  }

  // ── timers ────────────────────────────────────────────────────────────
  private clearTimer(name: 'retryTimer' | 'pingTimer' | 'helloTimer' | 'staleTimer' | 'faceTimer' | 'silenceTimer'): void {
    const h = this[name];
    if (h !== null) this.clock.clearTimeout(h);
    this[name] = null;
  }

  private clearAllTimers(): void {
    for (const n of ['retryTimer', 'pingTimer', 'helloTimer', 'staleTimer', 'faceTimer', 'silenceTimer'] as const) this.clearTimer(n);
  }

  private startPing(): void {
    this.clearTimer('pingTimer');
    const tick = () => {
      this.pingTimer = null;
      if (!this.sock || !this.handshaken) return;
      this.sendPing();
      this.pingTimer = this.clock.setTimeout(tick, this.heartbeatS * 1000);
    };
    this.pingTimer = this.clock.setTimeout(tick, this.heartbeatS * 1000);
  }

  private sendPing(): void {
    void this.deps.outbox.stats(this.clock.now()).then((s) => this.send(pingFrame(this.clock.now(), s.pending)));
  }

  /** Re-arm the single "no frame for stale_s" check for the time that is left (§4.1 rule 1–2). */
  private armStale(): void {
    this.clearTimer('staleTimer');
    const left = Math.max(0, this.lastFrameAt + this.staleS * 1000 - this.clock.now());
    this.staleTimer = this.clock.setTimeout(() => this.onStaleCheck(), left);
    this.armSilence();
  }

  /**
   * §6.2 rule 1: the sensors are released after 65 s without any gateway frame, long before the 120 s "PC offline"
   * mark — a microphone nobody is listening to is the worst state. Same single-timer scheme as `armStale`.
   */
  private armSilence(): void {
    this.clearTimer('silenceTimer');
    if (!this.started || this.silentStopped) return;
    const left = Math.max(0, this.lastFrameAt + SENSOR_SILENCE_MS - this.clock.now());
    this.silenceTimer = this.clock.setTimeout(() => this.onSilenceCheck(), left);
  }

  private onSilenceCheck(): void {
    this.silenceTimer = null;
    if (!this.started || this.kind === 'repair' || this.kind === 'incompatible' || this.kind === 'stopped') return;
    if (this.clock.now() - this.lastFrameAt < SENSOR_SILENCE_MS) {
      this.armSilence();
      return;
    }
    this.silentStopped = true;
    this.log('no gateway frame for 65 s: sensors released');
    void this.stopSensors(CONSENT_KEYS.slice(), 'silent');
  }

  private onStaleCheck(): void {
    this.staleTimer = null;
    if (!this.started || this.kind === 'repair' || this.kind === 'incompatible' || this.kind === 'stopped') return;
    const silent = this.clock.now() - this.lastFrameAt;
    if (silent < this.staleS * 1000) {
      this.armStale();
      return;
    }
    if (this.kind !== 'offline') {
      this.setKind('offline', 'silent');
      this.dropFace('offline');
      void this.stopSensors(CONSENT_KEYS.slice(), 'offline');
    }
    if (this.sock) {
      // Silent for stale_s with a "live" socket: the connection is dead, dial again.
      this.detach();
      this.scheduleRetry();
    }
  }

  // ── inbound ───────────────────────────────────────────────────────────
  /** Frames are handled strictly one after another: ordering (`bus_id`, config before ack) depends on it. */
  private enqueue(id: number, text: string): void {
    this.inbox = this.inbox
      .then(() => (id === this.connId ? this.handleText(text) : undefined))
      .catch((e) => this.log(`handler error ${(e as Error)?.name ?? 'Error'}`));
  }

  private async handleText(text: string): Promise<void> {
    const r = parseGatewayFrame(text);
    if (!r.ok) {
      this.log(`bad frame ${r.code}`);
      return;
    }
    const f = r.frame;
    if (!this.handshaken && f.type !== 'gw.hello' && f.type !== 'error') return;
    this.lastFrameAt = this.clock.now();
    if (this.silentStopped) {
      // The gateway is talking again: the sensors the 65 s rule released may be wanted back (the controller decides).
      this.silentStopped = false;
      this.armSilence();
      try {
        this.sensors.resume?.();
      } catch {
        this.log('sensor resume failed');
      }
    }
    switch (f.type) {
      case 'gw.hello':
        return this.onGwHello(f);
      case 'pong':
        return this.onPong(f);
      case 'ack':
        await this.deps.outbox.ack(f.seq);
        return;
      case 'node.config':
        return this.onConfig(f);
      case 'ask.close':
        this.closeAsk(f.question_id, f.reason, f.choice, true);
        return;
      case 'audio.ctl':
        this.log(`audio.ctl ${f.mic}${f.reason ? ` ${f.reason}` : ''}`);
        this.events.audio.emit({ type: 'ctl', mic: f.mic, reason: f.reason });
        return;
      case 'error':
        this.log(`gateway error ${f.code}${f.ref ? ` ref ${f.ref}` : ''}`);
        return;
      case 'event':
        return this.onEvent(f);
      default:
        return;
    }
  }

  private async onGwHello(f: GwHello): Promise<void> {
    if (f.protocol < PROTOCOL_MIN || f.protocol > PROTOCOL_VERSION) {
      this.log('gateway protocol not supported');
      this.detach();
      this.clearTimer('staleTimer');
      this.setKind('incompatible', 'protocol');
      return;
    }
    this.clearTimer('helloTimer');
    this.handshaken = true;
    this.sessionId = f.session;
    this.heartbeatS = f.heartbeat_s;
    this.staleS = f.stale_s;
    this.features = f.features ? { ...f.features } : undefined;
    this.attempt = 0;
    this.urlAttempt = 0;
    this.authFails = 0;
    this.failedToken = null;
    const rtt = Math.max(0, this.clock.now() - this.helloSentAt);
    this.addSample(rtt, f.server_time_ms - (this.helloSentAt + rtt / 2));
    this.setKind('live');
    this.armStale();
    this.startPing();
    // Replay (§4.4): drop what the gateway already has, apply the collapse/expiry rules, send the rest.
    await this.deps.outbox.ack(f.ack_seq);
    await this.deps.outbox.prepareReplay(this.clock.now());
    this.replayUpTo = (await this.deps.outbox.stats(this.clock.now())).lastSeq;
    this.sentSeq = 0;
    await this.flush();
  }

  private async onPong(f: PongFrame): Promise<void> {
    const rtt = Math.max(0, this.clock.now() - f.ts);
    this.addSample(rtt, f.server_time_ms - (f.ts + rtt / 2));
    await this.deps.outbox.ack(f.ack_seq);
    this.armStale();
    if (f.config_version !== this.configVersion && this.clock.now() - this.lastConfigGetAt >= CONFIG_GET_MIN_GAP_MS) {
      this.lastConfigGetAt = this.clock.now();
      this.send(configGetFrame());
    }
  }

  private addSample(rtt: number, skew: number): void {
    this.samples.push({ rtt, skew });
    if (this.samples.length > SKEW_SAMPLES) this.samples.shift();
    const best = this.samples.reduce((a, b) => (b.rtt < a.rtt ? b : a));
    this.skewMs = Math.round(best.skew);
    this.rttMs = best.rtt;
    const big = Math.abs(this.skewMs) > SKEW_ALERT_MS;
    if (big && !this.skewAlerted) {
      this.skewAlerted = true;
      const payload: NodeEventPayload = { kind: 'clock_skew', skew_ms: this.skewMs };
      void this.emit(TOPIC_EVENT, payload);
    } else if (!big) {
      this.skewAlerted = false;
    }
    this.events.link.emit(this.info());
  }

  private async flush(): Promise<void> {
    this.flushChain = this.flushChain
      .then(async () => {
        while (this.kind === 'live' && this.sock && this.handshaken) {
          const rows = await this.deps.outbox.after(this.sentSeq, 100);
          if (!rows.length) return;
          for (const row of rows) {
            if (!(this.kind === 'live' && this.sock && this.handshaken)) return;
            this.send(eventFrame(row, row.seq <= this.replayUpTo));
            this.sentSeq = row.seq;
          }
        }
      })
      .catch((e) => this.log(`flush error ${(e as Error)?.name ?? 'Error'}`));
    return this.flushChain;
  }

  // ── config ────────────────────────────────────────────────────────────
  private async onConfig(f: ConfigFrame): Promise<void> {
    const result = applyConfig(this.config, f.config);
    // A sensor whose consent is gone stops BEFORE the config is stored or acked (§3.4).
    const running = this.sensors.on();
    const mustStop = CONSENT_KEYS.filter((k) => !result.config.consent[k] && running[k]);
    if (mustStop.length) await this.stopSensors(mustStop, 'consent_revoked');
    let applied = true;
    try {
      await this.deps.config.save({ version: f.config_version, config: result.config });
    } catch {
      applied = false;
    }
    if (applied) {
      const previous = this.config;
      this.config = result.config;
      this.configVersion = f.config_version;
      this.events.config.emit({ version: f.config_version, config: result.config, previous, rejected: result.rejected });
      this.events.link.emit(this.info());
    }
    this.send(configAckFrame(f.config_version, applied, applied ? result.rejected : []));
    if (applied && result.rejected.length) {
      const payload: NodeEventPayload = { kind: 'config_rejected', keys: result.rejected };
      await this.emit(TOPIC_EVENT, payload);
    }
  }

  private async stopSensors(names: ConsentKey[], why: string): Promise<void> {
    const running = this.sensors.on();
    const active = names.filter((n) => running[n]);
    if (!active.length) return;
    try {
      await this.sensors.stop(active, why);
    } catch {
      this.log('sensor stop failed');
    }
  }

  // ── dispatch ──────────────────────────────────────────────────────────
  private remember(id: string): boolean {
    if (this.seen.has(id)) return false;
    this.seen.add(id);
    this.seenOrder.push(id);
    if (this.seenOrder.length > DEDUPE_SIZE) this.seen.delete(this.seenOrder.shift()!);
    return true;
  }

  private async onEvent(f: EventFrame): Promise<void> {
    if (!this.remember(f.id)) {
      this.log(`dup ${f.topic} ${f.id}`);
      return;
    }
    switch (f.topic) {
      case 'cmd.body.express':
        return this.onExpress(f as unknown as EventFrame<ExpressPayload>);
      case 'cmd.pet.speak':
        return this.onSpeak(f as unknown as EventFrame<PetSpeakPayload>);
      case 'cmd.owner.tell':
        return this.onTell(f as unknown as EventFrame<TellPayload>);
      case 'cmd.owner.ask':
        return this.onAsk(f as unknown as EventFrame<AskPayload>);
      default:
        this.log(`ignored topic ${f.topic}`);
    }
  }

  private async onExpress(f: EventFrame<ExpressPayload>): Promise<void> {
    const now = this.clock.now();
    const busId = f.ref?.bus_id ?? 0;
    // §4.1 rule 3: age = now + skew − ts must be ≤ stale_s, and bus_id must not go backwards.
    if (now + this.skewMs - f.ts > this.staleS * 1000) {
      this.log(`express ${f.id} stale`);
      return;
    }
    if (busId < this.lastBusId) {
      this.log(`express ${f.id} out of order`);
      return;
    }
    this.lastBusId = busId;
    this.face = { expression: f.payload.expression, appliedAt: now };
    this.events.face.emit({ type: 'express', payload: f.payload, busId, frameTs: f.ts, appliedLocalMs: now });
    // §4.1 rule 4: an expression nobody refreshed for stale_s falls back to calm.
    this.clearTimer('faceTimer');
    this.faceTimer = this.clock.setTimeout(() => {
      this.faceTimer = null;
      this.dropFace('stale');
    }, this.staleS * 1000);
    if (this.config.diag.express_ack) {
      const payload: NodeEventPayload = { kind: 'express_applied', bus_id: busId, applied_ms: now + this.skewMs, skew_ms: this.skewMs };
      await this.emit(TOPIC_EVENT, payload);
    }
  }

  private onSpeak(f: EventFrame<PetSpeakPayload>): void {
    const p = f.payload;
    const startServer = p.ts * 1000;
    const endServer = startServer + p.envelope.length * SPEECH_STEP_MS;
    // §3.5: a speech that ended more than 2 s ago is not worth a mouth.
    if (endServer + SPEECH_GRACE_MS < this.serverNow()) {
      this.log(`speak ${f.id} stale`);
      return;
    }
    this.events.face.emit({ type: 'speak', payload: p, busId: f.ref?.bus_id ?? 0, startLocalMs: startServer - this.skewMs });
  }

  private onTell(f: EventFrame<TellPayload>): void {
    const p = f.payload;
    if (this.serverNow() >= p.expires_ms) {
      this.log(`tell ${f.id} expired`);
      return;
    }
    this.events.notify.emit({
      type: 'tell',
      id: f.id,
      text: p.text,
      urgent: p.urgent,
      expiresMs: p.expires_ms,
      localExpiresMs: p.expires_ms - this.skewMs,
    });
  }

  private onAsk(f: EventFrame<AskPayload>): void {
    const p = f.payload;
    if (this.answered.has(p.question_id)) {
      this.log(`ask ${f.id} already answered here`);
      return;
    }
    if (this.serverNow() >= p.expires_ms) {
      this.log(`ask ${f.id} expired`);
      return;
    }
    const prev = this.asks.get(p.question_id);
    if (prev?.timer) this.clock.clearTimeout(prev.timer);
    const ask: OpenAsk = { questionId: p.question_id, options: p.options.slice(), expiresMs: p.expires_ms, timer: null };
    // Buttons disappear at expiry (§3.6).
    ask.timer = this.clock.setTimeout(() => {
      if (this.asks.get(p.question_id) === ask) this.closeAsk(p.question_id, 'expired');
    }, Math.max(0, p.expires_ms - this.serverNow()));
    this.asks.set(p.question_id, ask);
    this.events.notify.emit({
      type: 'ask',
      id: f.id,
      questionId: p.question_id,
      text: p.text,
      options: p.options.slice(),
      urgent: p.urgent,
      expiresMs: p.expires_ms,
      localExpiresMs: p.expires_ms - this.skewMs,
    });
  }

  private closeAsk(questionId: string, reason: AskCloseReason, choice?: string, fromGateway = false): void {
    const ask = this.asks.get(questionId);
    if (ask?.timer) this.clock.clearTimeout(ask.timer);
    this.asks.delete(questionId);
    if (fromGateway && reason === 'answered') this.answered.add(questionId);
    if (!(ASK_CLOSE_REASONS as readonly string[]).includes(reason)) return;
    // Always tell the notification layer: a card may exist for an ask this process no longer remembers.
    this.events.notify.emit({ type: 'ask_close', questionId, reason, choice });
  }
}
