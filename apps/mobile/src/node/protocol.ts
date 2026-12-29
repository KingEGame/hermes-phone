/**
 * Mate node protocol v1 — the wire contract of the second socket (`wss://<pc>:8098/v1/node`).
 *
 * Port of `src/core/node_protocol.py` in the Mate repo (spec: docs/superpowers/specs/2026-11-21-mate-node-protocol.md,
 * §3). Pure: no React, no native calls, no clock. `src/node/fixtures/*.json` is the shared contract; the tests
 * in `protocol.test.ts` validate every one of them with the validators below.
 *
 * Logging rule (§3.6): callers log topic, id and sizes — never message text and never a token.
 */

// ── Versions, timings, limits (§2.1, §3.3, §4.1) ────────────────────────
export const PROTOCOL_VERSION = 1;
export const PROTOCOL_MIN = 1;
export const HEARTBEAT_S = 30;
export const STALE_S = 120;
export const NODE_PORT = 8098;
export const NODE_PATH = '/v1/node';
export const MAX_FRAME = 65536;
export const MAX_TEXT = 4000;
export const MAX_OPTIONS = 5;
export const MAX_OPTION_LEN = 40;
export const MAX_ENVELOPE = 2400;
export const SPEECH_STEP_MS = 50;
/** An ask lives until answered or 20 min (§3.6); a tell 10 min. */
export const ASK_TTL_MS = 20 * 60_000;
export const TELL_TTL_MS = 10 * 60_000;

// ── Close codes (§3.8) ──────────────────────────────────────────────────
export const CLOSE = {
  NORMAL: 1000,
  RESTARTING: 1012,
  UNAUTHORIZED: 4001,
  REVOKED: 4003,
  SUPERSEDED: 4009,
  NODE_DISABLED: 4010,
  PROTOCOL_UNSUPPORTED: 4400,
  HELLO_TIMEOUT: 4408,
  FRAME_TOO_LARGE: 4413,
  BINARY_FRAME: 4415,
  RATE_LIMITED: 4429,
} as const;

export const ERROR_CODES = [
  'BAD_JSON',
  'UNKNOWN_TYPE',
  'VALIDATION_ERROR',
  'UNAUTHORIZED',
  'PROTOCOL_UNSUPPORTED',
  'ANSWER_INVALID',
  'NOT_ENABLED',
  'RATE_LIMITED',
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

// ── Vocabulary ──────────────────────────────────────────────────────────
export const EXPRESSIONS = [
  'calm',
  'listening',
  'thinking',
  'speaking',
  'waiting',
  'joy',
  'problem',
  'focus',
  'away',
  'sleep',
  'surprise',
  'search',
  'pensive',
] as const;
export type Expression = (typeof EXPRESSIONS)[number];

/** The Phase 1 three. A build with the native microphone adds `mic` (`HelloInfo.extraCapabilities`); `camera` and `sensors` are not declared by this card. */
export const PHASE1_CAPABILITIES = ['face', 'notify', 'status'] as const;
export const CONSENT_KEYS = ['mic', 'camera', 'sensors'] as const;
export type ConsentKey = (typeof CONSENT_KEYS)[number];
export const ASK_CLOSE_REASONS = ['answered', 'expired', 'unknown', 'invalid'] as const;
export type AskCloseReason = (typeof ASK_CLOSE_REASONS)[number];
export const START_REASONS = ['boot', 'update', 'crash_restart', 'user', 'unknown'] as const;
export type StartReason = (typeof START_REASONS)[number];
/** Kinds the node may send (§3.8, §4.2; voice spec §2.2, §2.3, §2.5, §5.1 since 1.1). */
export const NODE_EVENT_KINDS = [
  'app_started',
  'unlocked',
  'thermal',
  'battery_low',
  'charge_limit_exceeded',
  'express_applied',
  'config_rejected',
  'clock_skew',
  // 1.1
  'sensor_blocked',
  // MATE-A4: the phone was picked up (Mate §5 `fact.node.event {kind:"picked_up"}`); no other field.
  'picked_up',
  'audio_gate_noisy',
  'audio_dropped',
  'thermal_pause',
] as const;

// ── Voice (protocol 1.1, MP-N15): `audio.*` frames, the microphone's numbers (voice spec §2.5) ─────────
/** `audio.*` are live frames: no `seq`, no outbox, no ack. Sent only when `gw.hello.features.audio` ≥ 1. */
export const AUDIO = {
  CODECS: ['pcm_s16le'],
  RATE: 16_000,
  CH: 1,
  FRAME_MS: 30,
  FRAME_BYTES: 960,
  /** Raw bytes per chunk → JSON ≤ 44 KiB, inside the 64 KiB frame limit. */
  CHUNK_MAX_BYTES: 32_768,
  /** A steady chunk: 1..16 frames (the steady size is 3 = 90 ms). Only chunk 0 may carry the pre-roll (≤ 34). */
  CHUNK_MAX_FRAMES: 16,
  FIRST_CHUNK_MAX_FRAMES: 34,
  /** Sustained for 5 s, more than this closes the session with 4429. */
  CHUNKS_PER_S: 15,
  STREAM_MAX_MS: 120_000,
  QUEUE_MAX_MS: 2_000,
  HB_PERIOD_MS: 1_000,
} as const;
export const AUDIO_SOURCES = ['voice_communication', 'voice_recognition'] as const;
export type AudioSource = (typeof AUDIO_SOURCES)[number];
export const AUDIO_STATES = ['listening', 'paused', 'yielded', 'blocked', 'stopped'] as const;
export type AudioState = (typeof AUDIO_STATES)[number];
export const AUDIO_END_REASONS = ['hangover', 'rotate', 'yield', 'stop', 'link'] as const;
export const AUDIO_CTL_REASONS = ['pc_not_listening', 'quiet_hours', 'consent', 'yield_ack'] as const;
export const AUDIO_CTL_MIC = ['pause', 'resume'] as const;
export const SENSOR_NAMES = ['mic', 'camera'] as const;
/** What this build may declare in `node.hello.capabilities` on top of the Phase 1 three. */
export const MIC_CAPABILITY = 'mic';
/** `speaker` is declared only by a build that has the native speaker (MP-N16); it needs no consent flag (§6.1: playback only). */
export const SPEAKER_CAPABILITY = 'speaker';
/** `camera` is declared only by a build that has the native presence camera (MP-N17); the gateway answers NOT_ENABLED until consent.camera is on. */
export const CAMERA_CAPABILITY = 'camera';
/** `sensors` (MATE-A4) is declared only by a build with the native motion/light/notification/usage parts; NOT_ENABLED until `consent.sensors` is on. */
export const SENSORS_CAPABILITY = 'sensors';

// ── Presence (protocol 1.1, MP-N17): `fact.presence.node`, a LIVE event (voice spec §5.2) ─────────────
/** Topics that travel as `live: true` events: no `seq`, no outbox, no ack, latest wins. */
export const LIVE_TOPICS = ['fact.presence.node', 'fact.voice.level', 'fact.sensor.node'] as const;
/** A live frame's payload is numbers and labels, never pixels: at most this many bytes. */
export const LIVE_PAYLOAD_MAX = 512;
/** Per-topic override of the live cap (Mate `LIVE_PAYLOAD_MAX_BY_TOPIC`, FIX-50 AUD-1-10): the largest `fact.sensor.node` the schema allows is 529 B. */
export const LIVE_PAYLOAD_MAX_BY_TOPIC: Readonly<Record<string, number>> = { 'fact.sensor.node': 768 };
export function livePayloadMax(topic: string): number {
  return LIVE_PAYLOAD_MAX_BY_TOPIC[topic] ?? LIVE_PAYLOAD_MAX;
}
export const PRESENCE_POSTURES = ['upright', 'leaning', 'hunched'] as const;
export const PRESENCE_TOPIC = 'fact.presence.node';

export const NODE_TO_GW_TYPES = [
  'node.hello',
  'node.config.ack',
  'node.config.get',
  'ping',
  'bye',
  'event',
  'audio.start',
  'audio.chunk',
  'audio.end',
  'audio.hb',
] as const;
export const GW_TO_NODE_TYPES = [
  'gw.hello',
  'node.config',
  'pong',
  'ack',
  'ask.close',
  'error',
  'event',
  'audio.ctl',
] as const;
export const KNOWN_TYPES = [...new Set<string>([...NODE_TO_GW_TYPES, ...GW_TO_NODE_TYPES])].sort();
export const NODE_TO_GW_TOPICS = ['fact.node.status', 'fact.node.event', 'fact.owner.answer'] as const;
export const GW_TO_NODE_TOPICS = ['cmd.body.express', 'cmd.pet.speak', 'cmd.owner.ask', 'cmd.owner.tell'] as const;
export const PET_SPEAK_DROP = ['audio', 'badge', 'expr', 'gesture'] as const;

export type Direction = 'node->gw' | 'gw->node';

// ── Payload types ───────────────────────────────────────────────────────
export interface ExpressPayload {
  expression: Expression;
  speaking: boolean;
  intensity: number;
  gaze: string;
  mouth: string;
  hold_ms?: number;
  reason?: string;
  caption?: string;
}

export interface PetSpeakPayload {
  id: string;
  /** Unix SECONDS (float), gateway clock — unlike the frame `ts`, which is ms. */
  ts: number;
  text: string;
  /** One 0..1 value per 50 ms. */
  envelope: number[];
}

export interface TellPayload {
  text: string;
  urgent: boolean;
  expires_ms: number;
}

export interface AskPayload {
  question_id: string;
  text: string;
  options: string[];
  urgent: boolean;
  expires_ms: number;
}

export interface AnswerPayload {
  question_id: string;
  choice: string;
  option_index: number;
  answered_ms: number;
}

/** `cmd.node.notify` is a BUS payload (router → gateway), never a wire frame; kept for the fixture check. */
export interface NotifyBusPayload {
  kind: 'ask' | 'tell';
  question_id?: string;
  text: string;
  options?: string[];
  urgent: boolean;
  route?: string;
  expires_ms: number;
}

export interface NodeConfig {
  consent: Record<ConsentKey, boolean>;
  quiet_hours: string;
  face: { caption: boolean };
  desk: {
    brightness_floor: number;
    brightness_night_max: number;
    drift_px: number;
    drift_period_s: number;
    screen_off_when_away_s: number;
    screen_off_in_quiet_hours: boolean;
  };
  status: { interval_s: number };
  diag: { express_ack: boolean };
  charge: { limit_expected_pct: number; warn_temp_c: number };
  thermal: { pause_heavy_above_c: number };
  /** 1.1 (voice spec §2.9): the microphone. */
  audio: AudioConfig;
  /** 1.1 (voice spec §5.1, §2.9): the presence camera's tempo and heat limits (MP-N17). */
  presence: PresenceConfig;
}

export interface PresenceConfig {
  /** Seconds between bursts while someone is present / while nobody (or unknown). Doubled above `charge.warn_temp_c`. */
  period_present_s: number;
  period_absent_s: number;
  /** Frames per burst. */
  burst_frames: number;
  /** The posture is computed every N-th burst, and whenever `present` just changed. */
  pose_every: number;
  /** Heat: paused at this battery temperature (or Android thermal status ≥ 2), resumed below `resume_below_c`. */
  pause_above_c: number;
  resume_below_c: number;
}

export interface AudioConfig {
  source: AudioSource;
  aec: boolean;
  ns: boolean;
  agc: boolean;
  gate_start: number;
  gate_stop: number;
  preroll_ms: number;
  hangover_ms: number;
  chunk_frames: number;
  tts_gate: number;
  tts_min_voiced_ms: number;
  duck_db: number;
  volume: number;
}

export interface StatusPayload {
  battery: { pct: number; charging: boolean; plugged?: string | null; temp_c?: number | null; health?: string | null };
  charge?: { limit_expected_pct: number; max_pct_24h: number; minutes_above_limit_24h: number };
  screen?: { on: boolean; mode?: string; brightness?: number | null; dim_reason?: string | null };
  face?: { expression: string; since_ms?: number; fps?: number | null };
  net?: { type: string; rssi_dbm?: number | null; path?: string | null };
  app?: { version: string; build: number; protocol: number; uptime_s: number; last_start_reason: StartReason };
  device?: { model?: string | null; os?: string | null; patch?: string | null; thermal_status?: string | null };
  sensors_on: Record<ConsentKey, boolean>;
  config_version: number;
  outbox?: { pending: number; oldest_age_s: number };
}

export type NodeEventPayload =
  | { kind: 'app_started'; reason: StartReason; since_boot_s?: number }
  | { kind: 'unlocked' }
  | { kind: 'thermal'; status: string }
  | { kind: 'battery_low'; pct: number }
  | { kind: 'charge_limit_exceeded'; minutes: number }
  | { kind: 'express_applied'; bus_id: number; applied_ms: number; skew_ms?: number }
  | { kind: 'config_rejected'; keys: string[] }
  | { kind: 'clock_skew'; skew_ms: number }
  | { kind: 'sensor_blocked'; sensor: (typeof SENSOR_NAMES)[number]; reason: string }
  | { kind: 'picked_up' }
  | { kind: 'audio_dropped'; ms: number }
  | { kind: 'audio_gate_noisy'; gate_duty_10m?: number; threshold?: number }
  /** The presence camera paused for heat (voice spec §5.1): the battery temperature that did it, when known. */
  | { kind: 'thermal_pause'; temp_c?: number; sensor?: string };

// ── Frame types ─────────────────────────────────────────────────────────
export interface NodeHello {
  type: 'node.hello';
  protocol: { min: number; max: number };
  token: string;
  node_id: string;
  install_id: string;
  app_version?: string;
  build?: number;
  capabilities?: string[];
  display?: { w?: number; h?: number; density?: number; fps_max?: number };
  config_version: number;
  outbox?: { pending?: number; last_seq?: number };
  clock_ms?: number;
}

export interface GwHello {
  type: 'gw.hello';
  protocol: number;
  gateway_version: string;
  node_id: string;
  session: string;
  server_time_ms: number;
  heartbeat_s: number;
  stale_s: number;
  ack_seq: number;
  config_version: number;
  limits: { max_frame: number };
  /** 1.1: what the gateway can take (voice spec §2.8). A newer node sends no frame an older gateway rejects. */
  features?: { audio?: number; tts?: number; presence?: number; sensors?: number };
}

export interface ConfigFrame {
  type: 'node.config';
  config_version: number;
  issued_ms: number;
  config: Record<string, unknown>;
}

export interface ConfigAckFrame {
  type: 'node.config.ack';
  config_version: number;
  applied: boolean;
  rejected: string[];
}

export interface ConfigGetFrame {
  type: 'node.config.get';
}

export interface PingFrame {
  type: 'ping';
  ts: number;
  pending?: number;
}

export interface PongFrame {
  type: 'pong';
  ts: number;
  server_time_ms: number;
  ack_seq: number;
  config_version: number;
}

export interface AckFrame {
  type: 'ack';
  seq: number;
}

export interface AskCloseFrame {
  type: 'ask.close';
  question_id: string;
  reason: AskCloseReason;
  choice?: string;
}

export interface ErrorFrame {
  type: 'error';
  code: ErrorCode;
  ref?: string;
  message?: string;
}

export interface ByeFrame {
  type: 'bye';
  reason?: string;
}

/** `audio.start` … `audio.hb`: node → gateway, live (voice spec §2.5). Built natively; typed here for tests and tools. */
export interface AudioStartFrame {
  type: 'audio.start';
  stream: string;
  codec: 'pcm_s16le';
  rate: 16000;
  ch: 1;
  frame_ms: 30;
  t0_ms: number;
  preroll_ms: number;
  src: AudioSource;
  aec: boolean;
  tts?: boolean;
}

export interface AudioChunkFrame {
  type: 'audio.chunk';
  stream: string;
  n: number;
  t_ms: number;
  frames: number;
  vad?: number;
  tts?: boolean;
  /** Base64 of `frames` × 960 bytes of s16le PCM. */
  data: string;
}

export interface AudioEndFrame {
  type: 'audio.end';
  stream: string;
  n: number;
  t_end_ms: number;
  reason: (typeof AUDIO_END_REASONS)[number];
}

export interface AudioHbFrame {
  type: 'audio.hb';
  t_ms: number;
  state: AudioState;
  gate: 'open' | 'closed';
  src?: AudioSource;
  aec?: boolean;
  ns?: boolean;
  level_db?: number;
  gate_duty_10m?: number;
  dropped_ms?: number;
  reason?: string;
}

/** Gateway → node: pause or resume the microphone (voice spec §2.6). */
export interface AudioCtlFrame {
  type: 'audio.ctl';
  mic: (typeof AUDIO_CTL_MIC)[number];
  reason?: (typeof AUDIO_CTL_REASONS)[number];
}

export interface EventFrame<P = Record<string, unknown>> {
  type: 'event';
  topic: string;
  id: string;
  ts: number;
  /** Node → gateway only, except on a live frame (`live: true`), which has none. */
  seq?: number;
  /** Gateway → node only. */
  ref?: { bus_id: number };
  replay?: boolean;
  /** A live frame (voice spec §5.2): no `seq`, no outbox, no ack; the latest one wins. */
  live?: boolean;
  payload: P;
}

export type Frame =
  | NodeHello
  | GwHello
  | ConfigFrame
  | ConfigAckFrame
  | ConfigGetFrame
  | PingFrame
  | PongFrame
  | AckFrame
  | AskCloseFrame
  | ErrorFrame
  | ByeFrame
  | AudioStartFrame
  | AudioChunkFrame
  | AudioEndFrame
  | AudioHbFrame
  | AudioCtlFrame
  | EventFrame;

// ── Validation ──────────────────────────────────────────────────────────
export class FrameError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'FrameError';
  }
}

type Obj = Record<string, unknown>;

function fail(message: string, code: ErrorCode = 'VALIDATION_ERROR'): never {
  throw new FrameError(code, message);
}

const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v);
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

interface Opts {
  lo?: number;
  hi?: number;
  required?: boolean;
  where?: string;
}

function int(d: Obj, key: string, o: Opts = {}): number | undefined {
  const w = o.where ?? '';
  const v = d[key];
  if (v === undefined || v === null) {
    if (o.required ?? true) fail(`${w}${key}: required`);
    return undefined;
  }
  if (!isInt(v)) fail(`${w}${key}: must be an integer`);
  if (o.lo !== undefined && v < o.lo) fail(`${w}${key}: below ${o.lo}`);
  if (o.hi !== undefined && v > o.hi) fail(`${w}${key}: above ${o.hi}`);
  return v;
}

function num(d: Obj, key: string, o: Opts = {}): number | undefined {
  const w = o.where ?? '';
  const v = d[key];
  if (v === undefined || v === null) {
    if (o.required ?? true) fail(`${w}${key}: required`);
    return undefined;
  }
  if (!isNum(v)) fail(`${w}${key}: must be a number`);
  if (o.lo !== undefined && v < o.lo) fail(`${w}${key}: below ${o.lo}`);
  if (o.hi !== undefined && v > o.hi) fail(`${w}${key}: above ${o.hi}`);
  return v;
}

function str(d: Obj, key: string, o: Opts & { max?: number; min?: number } = {}): string | undefined {
  const w = o.where ?? '';
  const v = d[key];
  if (v === undefined || v === null) {
    if (o.required ?? true) fail(`${w}${key}: required`);
    return undefined;
  }
  if (typeof v !== 'string') fail(`${w}${key}: must be a string`);
  if (v.length < (o.min ?? 1)) fail(`${w}${key}: too short`);
  if (v.length > (o.max ?? 128)) fail(`${w}${key}: too long`);
  return v;
}

function bool(d: Obj, key: string, o: Opts = {}): boolean | undefined {
  const w = o.where ?? '';
  const v = d[key];
  if (v === undefined || v === null) {
    if (o.required ?? true) fail(`${w}${key}: required`);
    return undefined;
  }
  if (typeof v !== 'boolean') fail(`${w}${key}: must be a boolean`);
  return v;
}

function obj(d: Obj, key: string, o: Opts = {}): Obj | undefined {
  const w = o.where ?? '';
  const v = d[key];
  if (v === undefined || v === null) {
    if (o.required ?? true) fail(`${w}${key}: required`);
    return undefined;
  }
  if (!isObj(v)) fail(`${w}${key}: must be an object`);
  return v;
}

function list(d: Obj, key: string, maxItems: number, o: Opts = {}): unknown[] | undefined {
  const w = o.where ?? '';
  const v = d[key];
  if (v === undefined || v === null) {
    if (o.required ?? true) fail(`${w}${key}: required`);
    return undefined;
  }
  if (!Array.isArray(v)) fail(`${w}${key}: must be an array`);
  if (v.length > maxItems) fail(`${w}${key}: more than ${maxItems} items`);
  return v;
}

const TOPIC_RE = /^(fact|decision|cmd)(\.[a-z0-9_]+)+$/;
const NODE_ID_RE = /^[a-z0-9_-]{1,32}$/;
const CAP_RE = /^[a-z0-9_]{1,24}$/;
const KIND_RE = /^[a-z0-9_]{1,32}$/;
const QUIET_RE = /^([01]\d|2[0-3]):[0-5]\d-([01]\d|2[0-3]):[0-5]\d$/;

export function isNodeId(s: string): boolean {
  return NODE_ID_RE.test(s);
}

export function isQuietHours(s: string): boolean {
  return QUIET_RE.test(s);
}

/** Highest protocol version both ranges speak, or null when they do not meet. */
export function negotiate(nodeMin: number, nodeMax: number, gwMin = PROTOCOL_MIN, gwMax = PROTOCOL_VERSION): number | null {
  if (!isInt(nodeMin) || !isInt(nodeMax) || nodeMin < 1 || nodeMin > nodeMax) return null;
  const hi = Math.min(nodeMax, gwMax);
  const lo = Math.max(nodeMin, gwMin);
  return hi >= lo ? hi : null;
}

function checkHello(f: Obj): void {
  const proto = obj(f, 'protocol')!;
  const lo = int(proto, 'min', { lo: 1, where: 'protocol.' })!;
  const hi = int(proto, 'max', { lo: 1, where: 'protocol.' })!;
  if (lo > hi) fail('protocol: min above max');
  str(f, 'token', { max: 512 });
  const id = str(f, 'node_id', { max: 32 })!;
  if (!NODE_ID_RE.test(id)) fail('node_id: bad characters');
  str(f, 'install_id', { max: 64, min: 8 });
  str(f, 'app_version', { max: 32, required: false });
  int(f, 'build', { lo: 0, required: false });
  const caps = list(f, 'capabilities', 16, { required: false });
  for (const c of caps ?? []) if (typeof c !== 'string' || !CAP_RE.test(c)) fail('capabilities: items must be short lowercase names');
  const disp = obj(f, 'display', { required: false });
  if (disp) {
    for (const k of ['w', 'h', 'density']) int(disp, k, { lo: 1, required: false, where: 'display.' });
    num(disp, 'fps_max', { lo: 1, hi: 1000, required: false, where: 'display.' });
  }
  int(f, 'config_version', { lo: 0 });
  const ob = obj(f, 'outbox', { required: false });
  if (ob) {
    int(ob, 'pending', { lo: 0, required: false, where: 'outbox.' });
    int(ob, 'last_seq', { lo: 0, required: false, where: 'outbox.' });
  }
  int(f, 'clock_ms', { lo: 0, required: false });
}

function checkGwHello(f: Obj): void {
  int(f, 'protocol', { lo: 1 });
  str(f, 'gateway_version', { max: 32 });
  str(f, 'node_id', { max: 32 });
  str(f, 'session', { max: 64 });
  int(f, 'server_time_ms', { lo: 0 });
  int(f, 'heartbeat_s', { lo: 1 });
  int(f, 'stale_s', { lo: 1 });
  int(f, 'ack_seq', { lo: 0 });
  int(f, 'config_version', { lo: 0 });
  int(obj(f, 'limits')!, 'max_frame', { lo: 1, where: 'limits.' });
  const features = obj(f, 'features', { required: false });
  if (features) for (const k of ['audio', 'tts', 'presence', 'sensors']) int(features, k, { lo: 0, required: false, where: 'features.' });
}

function checkConfig(f: Obj): void {
  int(f, 'config_version', { lo: 0 });
  int(f, 'issued_ms', { lo: 0 });
  // The shape of `config` is checked key by key in applyConfig (config.ts): a bad value must be rejected
  // per key and never fail the whole frame, because unknown or wrong keys are the node's to ack (§3.4).
  obj(f, 'config');
}

function checkConfigAck(f: Obj): void {
  int(f, 'config_version', { lo: 0 });
  bool(f, 'applied');
  for (const k of list(f, 'rejected', 64)!) if (typeof k !== 'string' || k.length === 0 || k.length > 64) fail('rejected: items must be short strings');
}

function checkPing(f: Obj): void {
  int(f, 'ts', { lo: 0 });
  int(f, 'pending', { lo: 0, required: false });
}

function checkPong(f: Obj): void {
  int(f, 'ts', { lo: 0 });
  int(f, 'server_time_ms', { lo: 0 });
  int(f, 'ack_seq', { lo: 0 });
  int(f, 'config_version', { lo: 0 });
}

function checkAskClose(f: Obj): void {
  str(f, 'question_id', { max: 64 });
  const reason = str(f, 'reason', { max: 16 })!;
  if (!(ASK_CLOSE_REASONS as readonly string[]).includes(reason)) fail('reason: not one of ' + ASK_CLOSE_REASONS.join(','));
  str(f, 'choice', { max: MAX_OPTION_LEN, required: false });
}

function checkError(f: Obj): void {
  const code = str(f, 'code', { max: 32 })!;
  if (!(ERROR_CODES as readonly string[]).includes(code)) fail('code: unknown error code');
  str(f, 'ref', { max: 128, required: false });
  str(f, 'message', { max: 200, min: 0, required: false });
}

function checkExpress(p: Obj): void {
  const w = 'payload.';
  const e = str(p, 'expression', { max: 16, where: w })!;
  if (!(EXPRESSIONS as readonly string[]).includes(e)) fail('payload.expression: not one of the 13 names');
  bool(p, 'speaking', { where: w });
  num(p, 'intensity', { lo: 0, hi: 1, where: w });
  str(p, 'gaze', { max: 32, where: w });
  str(p, 'mouth', { max: 32, where: w });
  int(p, 'hold_ms', { lo: 0, required: false, where: w });
  str(p, 'reason', { max: 200, min: 0, required: false, where: w });
  str(p, 'caption', { max: MAX_TEXT, min: 0, required: false, where: w });
}

function checkPetSpeak(p: Obj): void {
  const w = 'payload.';
  str(p, 'id', { max: 64, where: w });
  num(p, 'ts', { lo: 0, where: w });
  str(p, 'text', { max: MAX_TEXT, min: 0, where: w });
  for (const v of list(p, 'envelope', MAX_ENVELOPE, { where: w })!) if (!isNum(v) || v < 0 || v > 1) fail('payload.envelope: values must be numbers in 0..1');
}

function checkOptions(p: Obj, w: string): void {
  const opts = list(p, 'options', MAX_OPTIONS, { where: w })!;
  if (opts.length < 1 || opts.length > MAX_OPTIONS) fail(`${w}options: need 1 to ${MAX_OPTIONS}`);
  for (const o of opts) if (typeof o !== 'string' || o.length === 0 || o.length > MAX_OPTION_LEN) fail(`${w}options: strings of 1 to ${MAX_OPTION_LEN} characters`);
  if (new Set(opts).size !== opts.length) fail(`${w}options: must be unique`);
}

function checkTell(p: Obj): void {
  str(p, 'text', { max: MAX_TEXT, where: 'payload.' });
  bool(p, 'urgent', { where: 'payload.' });
  int(p, 'expires_ms', { lo: 0, where: 'payload.' });
}

function checkAsk(p: Obj): void {
  str(p, 'question_id', { max: 64, where: 'payload.' });
  str(p, 'text', { max: MAX_TEXT, where: 'payload.' });
  checkOptions(p, 'payload.');
  bool(p, 'urgent', { where: 'payload.' });
  int(p, 'expires_ms', { lo: 0, where: 'payload.' });
}

function checkAnswer(p: Obj): void {
  str(p, 'question_id', { max: 64, where: 'payload.' });
  str(p, 'choice', { max: MAX_OPTION_LEN, where: 'payload.' });
  int(p, 'option_index', { lo: 0, hi: MAX_OPTIONS - 1, where: 'payload.' });
  int(p, 'answered_ms', { lo: 0, where: 'payload.' });
}

function checkStatus(p: Obj): void {
  const w = 'payload.';
  const bat = obj(p, 'battery', { where: w })!;
  num(bat, 'pct', { lo: 0, hi: 100, where: 'payload.battery.' });
  bool(bat, 'charging', { where: 'payload.battery.' });
  num(bat, 'temp_c', { lo: -50, hi: 150, required: false, where: 'payload.battery.' });
  const scr = obj(p, 'screen', { required: false, where: w });
  if (scr) {
    bool(scr, 'on', { where: 'payload.screen.' });
    num(scr, 'brightness', { lo: 0, hi: 1, required: false, where: 'payload.screen.' });
  }
  const face = obj(p, 'face', { required: false, where: w });
  if (face) {
    str(face, 'expression', { max: 16, where: 'payload.face.' });
    int(face, 'since_ms', { lo: 0, required: false, where: 'payload.face.' });
  }
  const net = obj(p, 'net', { required: false, where: w });
  if (net) str(net, 'type', { max: 16, where: 'payload.net.' });
  const app = obj(p, 'app', { required: false, where: w });
  if (app) {
    const r = str(app, 'last_start_reason', { max: 16, required: false, where: 'payload.app.' });
    if (r !== undefined && !(START_REASONS as readonly string[]).includes(r)) fail('payload.app.last_start_reason: unknown value');
  }
  const sensors = obj(p, 'sensors_on', { where: w })!;
  for (const k of CONSENT_KEYS) bool(sensors, k, { where: 'payload.sensors_on.' });
  int(p, 'config_version', { lo: 0, where: w });
  const ob = obj(p, 'outbox', { required: false, where: w });
  if (ob) int(ob, 'pending', { lo: 0, required: false, where: 'payload.outbox.' });
}

function checkEventKind(p: Obj): void {
  const w = 'payload.';
  const kind = str(p, 'kind', { max: 32, where: w })!;
  if (!KIND_RE.test(kind)) fail('payload.kind: bad characters');
  if (kind === 'app_started') {
    const r = str(p, 'reason', { max: 16, where: w })!;
    if (!(START_REASONS as readonly string[]).includes(r)) fail('payload.reason: not a start reason');
  } else if (kind === 'express_applied') {
    int(p, 'bus_id', { lo: 1, where: w });
    int(p, 'applied_ms', { lo: 0, where: w });
  } else if (kind === 'battery_low') {
    num(p, 'pct', { lo: 0, hi: 100, where: w });
  } else if (kind === 'thermal') {
    str(p, 'status', { max: 32, where: w });
  } else if (kind === 'charge_limit_exceeded') {
    num(p, 'minutes', { lo: 0, where: w });
  } else if (kind === 'config_rejected') {
    for (const k of list(p, 'keys', 64, { where: w })!) if (typeof k !== 'string' || k.length === 0 || k.length > 64) fail('payload.keys: items must be short strings');
  } else if (kind === 'sensor_blocked') {
    const sensor = str(p, 'sensor', { max: 16, where: w })!;
    if (!(SENSOR_NAMES as readonly string[]).includes(sensor)) fail('payload.sensor: not one of ' + SENSOR_NAMES.join(','));
    str(p, 'reason', { max: 64, min: 0, where: w });
  } else if (kind === 'picked_up') {
    // The event is the fact itself: no field may ride along (not a position, not a reading).
    for (const k of Object.keys(p)) if (k !== 'kind') fail(`payload.${k}: a picked_up event has no other field`);
  } else if (kind === 'audio_dropped') {
    int(p, 'ms', { lo: 0, where: w });
  } else if (kind === 'audio_gate_noisy') {
    num(p, 'gate_duty_10m', { lo: 0, hi: 1, required: false, where: w });
    num(p, 'threshold', { lo: 0, hi: 1, required: false, where: w });
  } else if (kind === 'thermal_pause') {
    num(p, 'temp_c', { lo: -50, hi: 150, required: false, where: w });
    str(p, 'sensor', { max: 16, required: false, where: w });
  }
}

// ── audio.* (voice spec §2.5), ported from `core/node_protocol.py` ──────────
/** Bytes of a string in UTF-8 (Hermes has no TextEncoder to lean on). */
export function utf8Size(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff) {
      n += 4; // a surrogate pair is one 4-byte code point
      i++;
    } else n += 3;
  }
  return n;
}
/** Size in bytes of a strict base64 string, or null when it is not one (no whitespace, correct padding). */
export function base64Size(s: string): number | null {
  if (s.length === 0 || s.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(s)) return null;
  const pad = s.endsWith('==') ? 2 : s.endsWith('=') ? 1 : 0;
  return (s.length / 4) * 3 - pad;
}

function oneOf(v: string | undefined, allowed: readonly string[], name: string): void {
  if (v === undefined || !allowed.includes(v)) fail(`${name}: not one of ${allowed.join(',')}`);
}

function checkAudioStart(f: Obj): void {
  str(f, 'stream', { max: 64 });
  oneOf(str(f, 'codec', { max: 16 }), AUDIO.CODECS, 'codec');
  if (int(f, 'rate') !== AUDIO.RATE) fail(`rate: must be ${AUDIO.RATE}`);
  if (int(f, 'ch') !== AUDIO.CH) fail(`ch: must be ${AUDIO.CH}`);
  if (int(f, 'frame_ms') !== AUDIO.FRAME_MS) fail(`frame_ms: must be ${AUDIO.FRAME_MS}`);
  int(f, 't0_ms', { lo: 0 });
  int(f, 'preroll_ms', { lo: 0, hi: 5000 });
  oneOf(str(f, 'src', { max: 24 }), AUDIO_SOURCES, 'src');
  bool(f, 'aec');
  bool(f, 'tts', { required: false });
}

function checkAudioChunk(f: Obj): void {
  str(f, 'stream', { max: 64 });
  const n = int(f, 'n', { lo: 0 })!;
  int(f, 't_ms', { lo: 0 });
  const frames = int(f, 'frames', { lo: 1, hi: AUDIO.FIRST_CHUNK_MAX_FRAMES })!;
  if (n > 0 && frames > AUDIO.CHUNK_MAX_FRAMES) fail(`frames: above ${AUDIO.CHUNK_MAX_FRAMES} (only chunk 0 may carry the pre-roll)`);
  num(f, 'vad', { lo: 0, hi: 1, required: false });
  bool(f, 'tts', { required: false });
  const data = f.data;
  if (typeof data !== 'string') fail('data: must be a base64 string');
  const size = base64Size(data);
  if (size === null) fail('data: not base64');
  if (size > AUDIO.CHUNK_MAX_BYTES) fail(`data: above ${AUDIO.CHUNK_MAX_BYTES} bytes`);
  if (size % AUDIO.FRAME_BYTES) fail(`data: not a multiple of ${AUDIO.FRAME_BYTES} bytes`);
  if (size !== frames * AUDIO.FRAME_BYTES) fail('frames: does not match the size of data');
}

function checkAudioEnd(f: Obj): void {
  str(f, 'stream', { max: 64 });
  int(f, 'n', { lo: 0 });
  int(f, 't_end_ms', { lo: 0 });
  oneOf(str(f, 'reason', { max: 16 }), AUDIO_END_REASONS, 'reason');
}

function checkAudioHb(f: Obj): void {
  int(f, 't_ms', { lo: 0 });
  const state = str(f, 'state', { max: 16 });
  oneOf(state, AUDIO_STATES, 'state');
  oneOf(str(f, 'gate', { max: 8 }), ['open', 'closed'], 'gate');
  const src = str(f, 'src', { max: 24, required: false });
  if (src !== undefined) oneOf(src, AUDIO_SOURCES, 'src');
  bool(f, 'aec', { required: false });
  bool(f, 'ns', { required: false });
  num(f, 'level_db', { lo: -200, hi: 20, required: false });
  num(f, 'gate_duty_10m', { lo: 0, hi: 1, required: false });
  int(f, 'dropped_ms', { lo: 0, required: false });
  str(f, 'reason', { max: 64, min: 0, required: state === 'blocked' });
}

function checkAudioCtl(f: Obj): void {
  const mic = str(f, 'mic', { max: 8 });
  oneOf(mic, AUDIO_CTL_MIC, 'mic');
  const reason = str(f, 'reason', { max: 24, required: mic === 'pause' });
  if (mic === 'pause') oneOf(reason, AUDIO_CTL_REASONS, 'reason');
}

function checkPresence(p: Obj): void {
  const w = 'payload.';
  bool(p, 'present', { required: false, where: w }); // null = unknown
  const posture = str(p, 'posture', { max: 16, required: false, where: w });
  if (posture !== undefined && !(PRESENCE_POSTURES as readonly string[]).includes(posture)) fail('payload.posture: not one of ' + PRESENCE_POSTURES.join(','));
  num(p, 'confidence', { lo: 0, hi: 1, where: w });
  num(p, 'upright_deg', { lo: -180, hi: 180, required: false, where: w });
  int(p, 'frames', { lo: 0, hi: 64, where: w });
  int(p, 'period_s', { lo: 1, hi: 3600, where: w });
  int(p, 'burst_ms', { lo: 0, required: false, where: w });
  str(p, 'stage', { max: 16, required: false, where: w });
  str(p, 'reason', { max: 32, min: 0, required: false, where: w });
  for (const [k, v] of Object.entries(p)) {
    if (typeof v === 'object' && v !== null) fail(`payload.${k}: no nested values in a presence frame`);
    if (typeof v === 'string' && v.length > 64) fail(`payload.${k}: too long`);
  }
}

const SENSORS_KEYS = ['motion', 'light', 'notif', 'usage'] as const;
/**
 * An app label is a name: letters, digits, `_`, `.`, `-`, space (Mate `SENSOR_APP_LABEL_RE`, FIX-50 AUD-1-09). Whole-string
 * match (`^…$` without the `m` flag: JS `$` does not accept a trailing newline); `\w` of Python str = Unicode letters/digits/`_`.
 */
const SENSOR_APP_LABEL_RE = /^[\p{L}\p{N}_.\- ]{1,24}$/u;

/** `fact.sensor.node`: a closed list of keys at every level, so a field that could carry content can never be added by accident. */
function checkSensors(p: Obj): void {
  const only = (o: Obj, keys: readonly string[], w: string) => {
    for (const k of Object.keys(o)) if (!keys.includes(k)) fail(`${w}${k.slice(0, 32)}: not a sensors field`);
  };
  only(p, SENSORS_KEYS, 'payload.');
  const motion = obj(p, 'motion', { required: false, where: 'payload.' });
  if (motion) {
    only(motion, ['state'], 'payload.motion.');
    const st = str(motion, 'state', { max: 8, where: 'payload.motion.' })!;
    if (!(SENSOR_MOTION_STATES as readonly string[]).includes(st)) fail('payload.motion.state: not one of ' + SENSOR_MOTION_STATES.join(','));
  }
  const light = obj(p, 'light', { required: false, where: 'payload.' });
  if (light) {
    only(light, ['bucket', 'lux'], 'payload.light.');
    const b = str(light, 'bucket', { max: 8, where: 'payload.light.' })!;
    if (!(SENSOR_LIGHT_BUCKETS as readonly string[]).includes(b)) fail('payload.light.bucket: not one of ' + SENSOR_LIGHT_BUCKETS.join(','));
    int(light, 'lux', { lo: 0, hi: 200_000, where: 'payload.light.' });
  }
  const notif = obj(p, 'notif', { required: false, where: 'payload.' });
  if (notif) {
    only(notif, ['total', 'apps'], 'payload.notif.');
    const total = int(notif, 'total', { lo: 0, hi: 9999, where: 'payload.notif.' })!;
    let appsSum = 0;
    for (const a of list(notif, 'apps', SENSOR_NOTIF_APPS_MAX, { where: 'payload.notif.' })!) {
      if (!isObj(a)) fail('payload.notif.apps: items must be objects');
      only(a, ['app', 'n'], 'payload.notif.apps.');
      // Mate counts code points (Python len), JS .length counts UTF-16 units: check the label by code points.
      const label = str(a, 'app', { max: 2 * SENSOR_APP_LABEL_MAX, min: 1, where: 'payload.notif.apps.' })!;
      if ([...label].length > SENSOR_APP_LABEL_MAX) fail('payload.notif.apps.app: too long');
      if (!SENSOR_APP_LABEL_RE.test(label)) fail('payload.notif.apps.app: not a name (letters, digits, . - _ and spaces)');
      appsSum += int(a, 'n', { lo: 1, hi: 9999, where: 'payload.notif.apps.' })!;
    }
    if (total < appsSum) fail("payload.notif.total: below the sum of the apps' n");
  }
  const usage = obj(p, 'usage', { required: false, where: 'payload.' });
  if (usage) {
    only(usage, ['window_min', 'screen_on_min', 'switches', 'longest_focus_min'], 'payload.usage.');
    int(usage, 'window_min', { lo: 1, hi: 180, where: 'payload.usage.' });
    int(usage, 'screen_on_min', { lo: 0, hi: 180, where: 'payload.usage.' });
    int(usage, 'switches', { lo: 0, hi: 9999, where: 'payload.usage.' });
    int(usage, 'longest_focus_min', { lo: 0, hi: 180, where: 'payload.usage.' });
  }
}

const PAYLOAD_CHECKS: Record<string, (p: Obj) => void> = {
  'cmd.body.express': checkExpress,
  'cmd.pet.speak': checkPetSpeak,
  'cmd.owner.tell': checkTell,
  'cmd.owner.ask': checkAsk,
  'fact.owner.answer': checkAnswer,
  'fact.node.status': checkStatus,
  'fact.presence.node': checkPresence,
  'fact.sensor.node': checkSensors,
};

function checkEvent(f: Obj, direction?: Direction): void {
  const topic = str(f, 'topic', { max: 96 })!;
  if (!TOPIC_RE.test(topic)) fail('topic: not a bus-style name');
  const id = str(f, 'id', { max: 128 })!;
  int(f, 'ts', { lo: 0 });
  const payload = obj(f, 'payload')!;
  const replay = bool(f, 'replay', { required: false });
  const live = bool(f, 'live', { required: false });
  const ref = obj(f, 'ref', { required: false });
  const busId = ref ? int(ref, 'bus_id', { lo: 1, where: 'ref.' }) : undefined;
  if (live === true && !(LIVE_TOPICS as readonly string[]).includes(topic)) fail('live: only live topics may set it');
  if (direction === 'node->gw') {
    if (live !== true) int(f, 'seq', { lo: 1 });
  } else if (f.seq !== undefined && f.seq !== null) int(f, 'seq', { lo: 1 });
  if (live === true && f.seq !== undefined && f.seq !== null) fail('seq: a live frame has none');
  if (live === true && direction !== 'gw->node') {
    const cap = livePayloadMax(topic);
    if (utf8Size(JSON.stringify(payload)) > cap) fail(`payload: a live frame carries at most ${cap} bytes`);
  }
  // An empty snapshot is not a reading (Mate FIX-50 AUD-1-09): nothing to publish.
  if (topic === SENSORS_TOPIC && !SENSORS_KEYS.some((k) => payload[k] !== undefined && payload[k] !== null)) fail('payload: a sensors frame carries at least one reading');
  if (direction === 'gw->node') {
    if (replay) fail('replay: only the node replays');
    if (!(GW_TO_NODE_TOPICS as readonly string[]).includes(topic)) fail('topic: not allowed gateway -> node');
    if (busId === undefined) fail('ref.bus_id: required');
    if (id !== `bus:${busId}`) fail('id: must be bus:<ref.bus_id>');
    if (topic === 'cmd.pet.speak') for (const k of PET_SPEAK_DROP) if (k in payload) fail(`payload.${k}: never leaves the PC`);
  }
  PAYLOAD_CHECKS[topic]?.(payload);
  if (topic === 'fact.node.event') checkEventKind(payload);
}

const CHECKS: Record<string, (f: Obj, d?: Direction) => void> = {
  'node.hello': checkHello,
  'gw.hello': checkGwHello,
  'node.config': checkConfig,
  'node.config.ack': checkConfigAck,
  'node.config.get': () => undefined,
  ping: checkPing,
  pong: checkPong,
  ack: (f) => void int(f, 'seq', { lo: 0 }),
  'ask.close': checkAskClose,
  error: checkError,
  bye: (f) => void str(f, 'reason', { max: 64, min: 0, required: false }),
  event: checkEvent,
  'audio.start': checkAudioStart,
  'audio.chunk': checkAudioChunk,
  'audio.end': checkAudioEnd,
  'audio.hb': checkAudioHb,
  'audio.ctl': checkAudioCtl,
};

/**
 * Check one decoded frame; returns it typed, or throws `FrameError(code, message)` (no payload text in the message).
 * `direction` adds the direction rules: which `type`s are allowed, `seq` required only from the node,
 * `ref.bus_id` and the topic whitelist for gateway frames. Unknown fields are ignored (§3.1).
 */
export function validateFrame(value: unknown, direction?: Direction): Frame {
  if (!isObj(value)) fail('frame must be a JSON object');
  const type = value.type;
  if (typeof type !== 'string') fail('type: required string');
  if (!KNOWN_TYPES.includes(type)) fail('unknown type', 'UNKNOWN_TYPE');
  if (direction === 'node->gw' && !(NODE_TO_GW_TYPES as readonly string[]).includes(type)) fail('type not accepted from a node', 'UNKNOWN_TYPE');
  if (direction === 'gw->node' && !(GW_TO_NODE_TYPES as readonly string[]).includes(type)) fail('type not sent by the gateway', 'UNKNOWN_TYPE');
  CHECKS[type]!(value, direction);
  return value as unknown as Frame;
}

export type ParseResult = { ok: true; frame: Frame } | { ok: false; code: ErrorCode; message: string };

/** Decode and validate one text frame from the gateway. Never throws. */
export function parseGatewayFrame(text: string): ParseResult {
  if (text.length > MAX_FRAME) return { ok: false, code: 'VALIDATION_ERROR', message: 'frame too large' };
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, code: 'BAD_JSON', message: 'not JSON' };
  }
  try {
    return { ok: true, frame: validateFrame(value, 'gw->node') };
  } catch (e) {
    if (e instanceof FrameError) return { ok: false, code: e.code, message: e.message };
    throw e;
  }
}

/** Validate the bus payload of `cmd.node.notify` (router → gateway; the node never sees it). */
export function validateNotifyPayload(p: unknown): NotifyBusPayload {
  if (!isObj(p)) fail('payload must be an object');
  const kind = str(p, 'kind', { max: 8 })!;
  if (kind !== 'ask' && kind !== 'tell') fail('kind: ask or tell');
  str(p, 'text', { max: MAX_TEXT });
  bool(p, 'urgent');
  str(p, 'route', { max: 32, required: false });
  int(p, 'expires_ms', { lo: 0 });
  if (kind === 'ask') {
    str(p, 'question_id', { max: 64 });
    checkOptions(p, '');
  }
  return p as unknown as NotifyBusPayload;
}

// ── Frame builders (node → gateway) ─────────────────────────────────────
export function nodeEventId(installId: string, seq: number): string {
  return `n-${installId.slice(0, 8)}-${String(seq).padStart(6, '0')}`;
}

/** The id of a live frame: `n-<install>-L000041` (the `L` keeps it apart from outbox ids; voice spec §5.2). */
export function nodeLiveId(installId: string, n: number): string {
  return `n-${installId.slice(0, 8)}-L${String(n).padStart(6, '0')}`;
}

/** The payload of `fact.presence.node` (§5.2): labels and numbers, ≤ 512 B, no field that can hold a pixel. */
export type PresencePayload = {
  present: boolean | null;
  posture: (typeof PRESENCE_POSTURES)[number] | null;
  confidence: number;
  upright_deg?: number;
  frames: number;
  period_s: number;
  burst_ms: number;
  stage: string;
  reason: string;
};

/** A live presence frame: no `seq`, no outbox, no ack; the latest one wins. */
export function presenceLiveFrame(id: string, ts: number, payload: PresencePayload): EventFrame<PresencePayload> {
  return { type: 'event', topic: PRESENCE_TOPIC, id, ts, live: true, payload };
}

// ── Sensors (MATE-A4): `fact.sensor.node`, a LIVE event — labels and counts, never content ────────────────────
export const SENSORS_TOPIC = 'fact.sensor.node';
export const SENSOR_MOTION_STATES = ['still', 'held', 'moving'] as const;
export const SENSOR_LIGHT_BUCKETS = ['dark', 'dim', 'normal', 'bright'] as const;
/** At most this many apps in a notification summary, each label at most this many characters. */
export const SENSOR_NOTIF_APPS_MAX = 5;
export const SENSOR_APP_LABEL_MAX = 24;

/**
 * The payload of `fact.sensor.node`. Every field is optional (a sensor that is off or has no reading is absent, so the PC
 * never keeps a value the owner has withdrawn). There is NO field that can hold text, a title, a package name, an app
 * name in the usage numbers, a position or a pixel: `checkSensors` rejects any key outside this list.
 */
export type SensorsPayload = {
  motion?: { state: (typeof SENSOR_MOTION_STATES)[number] };
  light?: { bucket: (typeof SENSOR_LIGHT_BUCKETS)[number]; lux: number };
  /** Other apps' notifications: a count and the posting app's display name, nothing else. */
  notif?: { total: number; apps: Array<{ app: string; n: number }> };
  /** Aggregates of the last `window_min` minutes. */
  usage?: { window_min: number; screen_on_min: number; switches: number; longest_focus_min: number };
};

/** A live sensors frame: no `seq`, no outbox, no ack; the latest one wins. */
export function sensorsLiveFrame(id: string, ts: number, payload: SensorsPayload): EventFrame<SensorsPayload> {
  return { type: 'event', topic: SENSORS_TOPIC, id, ts, live: true, payload };
}

export interface HelloInfo {
  nodeId: string;
  installId: string;
  token: string;
  appVersion?: string;
  build?: number;
  display?: { w: number; h: number; density: number; fps_max: number };
  configVersion: number;
  outbox: { pending: number; last_seq: number };
  clockMs: number;
  /** Extra capabilities on top of the Phase 1 three: `mic` only when the native microphone exists in this build. */
  extraCapabilities?: readonly string[];
}

export function nodeHello(i: HelloInfo): NodeHello {
  const f: NodeHello = {
    type: 'node.hello',
    protocol: { min: PROTOCOL_MIN, max: PROTOCOL_VERSION },
    token: i.token,
    node_id: i.nodeId,
    install_id: i.installId,
    capabilities: [...PHASE1_CAPABILITIES, ...(i.extraCapabilities ?? [])],
    config_version: i.configVersion,
    outbox: i.outbox,
    clock_ms: i.clockMs,
  };
  if (i.appVersion) f.app_version = i.appVersion;
  if (i.build !== undefined) f.build = i.build;
  if (i.display) f.display = i.display;
  return f;
}

export const pingFrame = (ts: number, pending: number): PingFrame => ({ type: 'ping', ts, pending });
export const configGetFrame = (): ConfigGetFrame => ({ type: 'node.config.get' });
export const byeFrame = (reason: string): ByeFrame => ({ type: 'bye', reason });
export const configAckFrame = (version: number, applied: boolean, rejected: string[]): ConfigAckFrame => ({
  type: 'node.config.ack',
  config_version: version,
  applied,
  rejected,
});

export interface OutboxEventRow {
  seq: number;
  id: string;
  topic: string;
  ts: number;
  payload: unknown;
}

/** One outbox row as a wire frame; `replay: true` only for rows re-sent after a (re)connect (§4.4). */
export function eventFrame(row: OutboxEventRow, replay: boolean): EventFrame {
  const f: EventFrame = { type: 'event', topic: row.topic, id: row.id, ts: row.ts, seq: row.seq, payload: row.payload as Record<string, unknown> };
  if (replay) f.replay = true;
  return f;
}

/** `wss://<host>:8098/v1/node` from a bridge base URL (`https://<host>:8097`). Null when there is no host. */
export function nodeUrl(baseUrl: string, port = NODE_PORT): string | null {
  const m = /^https?:\/\/(\[[^\]]+\]|[^/:?#]+)/i.exec(baseUrl.trim());
  return m ? `wss://${m[1]}:${port}${NODE_PATH}` : null;
}
