/**
 * Node status (§3.7): what the phone reports about itself, and when it reports it.
 *
 *  - `buildStatus` turns a raw native snapshot plus app facts into the `fact.node.status` payload (pure);
 *  - `ChargeTracker` keeps 24 h of battery samples for `max_pct_24h`, `minutes_above_limit_24h` and the
 *    "95 % or more for over 6 h" warning (Android has no public "limit to 80 %" flag, §3.7);
 *  - `detectEvents` finds the rare moments of §3.8 (`app_started`, `unlocked`, `thermal`, `battery_low`,
 *    `charge_limit_exceeded`);
 *  - `StatusReporter` is the loop: on connect, every `status.interval_s`, and on change, at most once per 5 s.
 *
 * Nothing here touches a native module: the provider injects `read()`. No microphone or camera field exists.
 */
import type { Clock } from './channel';
import { TOPIC_EVENT, TOPIC_STATUS } from './outbox';
import {
  PROTOCOL_VERSION,
  START_REASONS,
  type ConsentKey,
  type NodeConfig,
  type NodeEventPayload,
  type StartReason,
  type StatusPayload,
} from './protocol';

export const STATUS_MIN_GAP_MS = 5_000;
export const STATUS_CHECK_MS = 10_000;
export const BATTERY_LOW_PCT = 15;
export const BATTERY_LOW_RESET_PCT = 20;
export const HIGH_CHARGE_PCT = 95;
export const HIGH_CHARGE_MS = 6 * 3_600_000;
/** Charging stops "at 80" but the gauge reads a point or two over; only more than this counts as above the limit. */
export const LIMIT_TOLERANCE_PCT = 2;
const DAY_MS = 24 * 3_600_000;
const MAX_SAMPLE_GAP_MS = 5 * 60_000;

/** What the native side can tell (all optional: an old build, a test or iOS has none of it). */
export interface NativeSnapshot {
  battery?: { pct: number; charging: boolean; plugged?: string | null; tempC?: number | null; health?: string | null } | null;
  thermalStatus?: string | null;
  screenOn?: boolean | null;
  locked?: boolean | null;
  net?: { type: string; rssiDbm?: number | null } | null;
  device?: { model?: string | null; os?: string | null; patch?: string | null } | null;
  startReason?: string | null;
  sinceBootS?: number | null;
}

export interface StatusInput {
  nowMs: number;
  snapshot: NativeSnapshot;
  app: { version: string; build: number; startedAtMs: number };
  startReason: StartReason;
  configVersion: number;
  config: NodeConfig;
  /** The address kind in use: `lan | tailscale | name`. */
  netPath: string | null;
  screenMode: string;
  face: { expression: string; sinceMs: number; fps?: number | null } | null;
  outbox: { pending: number; oldestAgeS: number };
  sensorsOn: Record<ConsentKey, boolean>;
  /** Desk mode (MP-N5): the screen brightness the desk asks for, 0..1, and why it is dim (`night`, `thermal`). */
  screenBrightness?: number | null;
  dimReason?: string | null;
}

export function parseStartReason(v: unknown): StartReason {
  return (START_REASONS as readonly string[]).includes(v as string) ? (v as StartReason) : 'unknown';
}

export class ChargeTracker {
  private samples: Array<{ t: number; pct: number }> = [];
  private highSince: number | null = null;
  private highAlerted = false;

  record(nowMs: number, pct: number): void {
    this.samples.push({ t: nowMs, pct });
    const cut = nowMs - DAY_MS;
    while (this.samples.length && this.samples[0]!.t < cut) this.samples.shift();
    if (pct >= HIGH_CHARGE_PCT) {
      if (this.highSince === null) this.highSince = nowMs;
    } else {
      this.highSince = null;
      this.highAlerted = false;
    }
  }

  summary(nowMs: number, limitPct: number): { max_pct_24h: number; minutes_above_limit_24h: number } {
    const cut = nowMs - DAY_MS;
    const inWindow = this.samples.filter((s) => s.t >= cut);
    let max = 0;
    let ms = 0;
    for (let i = 0; i < inWindow.length; i++) {
      const s = inWindow[i]!;
      max = Math.max(max, s.pct);
      const next = inWindow[i + 1]?.t ?? nowMs;
      if (s.pct > limitPct + LIMIT_TOLERANCE_PCT) ms += Math.min(MAX_SAMPLE_GAP_MS, Math.max(0, next - s.t));
    }
    return { max_pct_24h: Math.round(max), minutes_above_limit_24h: Math.round(ms / 60_000) };
  }

  /** Minutes the level has been at or above 95 % without a break, once past 6 h and not reported yet. */
  highChargeAlert(nowMs: number): number | null {
    if (this.highSince === null || this.highAlerted) return null;
    const ms = nowMs - this.highSince;
    if (ms <= HIGH_CHARGE_MS) return null;
    this.highAlerted = true;
    return Math.round(ms / 60_000);
  }
}

/** The §3.7 payload, or null when the platform gave no battery (the gateway requires it; nothing is invented). */
export function buildStatus(i: StatusInput, charge: ChargeTracker): StatusPayload | null {
  const b = i.snapshot.battery;
  if (!b) return null;
  const limit = i.config.charge.limit_expected_pct;
  const p: StatusPayload = {
    battery: { pct: Math.round(b.pct), charging: b.charging },
    charge: { limit_expected_pct: limit, ...charge.summary(i.nowMs, limit) },
    sensors_on: { ...i.sensorsOn },
    config_version: i.configVersion,
    outbox: { pending: i.outbox.pending, oldest_age_s: i.outbox.oldestAgeS },
    app: {
      version: i.app.version,
      build: i.app.build,
      protocol: PROTOCOL_VERSION,
      uptime_s: Math.max(0, Math.round((i.nowMs - i.app.startedAtMs) / 1000)),
      last_start_reason: i.startReason,
    },
  };
  if (b.plugged != null) p.battery.plugged = b.plugged;
  if (b.tempC != null && Number.isFinite(b.tempC)) p.battery.temp_c = Math.round(b.tempC * 10) / 10;
  if (b.health != null) p.battery.health = b.health;
  if (i.snapshot.screenOn != null) {
    p.screen = { on: i.snapshot.screenOn, mode: i.screenMode };
    if (i.screenBrightness != null && Number.isFinite(i.screenBrightness)) {
      p.screen.brightness = Math.round(i.screenBrightness * 100) / 100;
    }
    if (i.dimReason) p.screen.dim_reason = i.dimReason;
  }
  if (i.face) {
    p.face = { expression: i.face.expression, since_ms: Math.max(0, Math.round(i.face.sinceMs)) };
    if (i.face.fps != null) p.face.fps = i.face.fps;
  }
  const n = i.snapshot.net;
  if (n) {
    p.net = { type: n.type };
    if (n.rssiDbm != null) p.net.rssi_dbm = n.rssiDbm;
    if (i.netPath) p.net.path = i.netPath;
  }
  const d = i.snapshot.device;
  if (d || i.snapshot.thermalStatus != null) {
    p.device = {};
    if (d?.model) p.device.model = d.model;
    if (d?.os) p.device.os = d.os;
    if (d?.patch) p.device.patch = d.patch;
    if (i.snapshot.thermalStatus != null) p.device.thermal_status = i.snapshot.thermalStatus;
  }
  return p;
}

/** What changed between two reports that deserves a status of its own (plug, screen, thermal, network path). */
export function changeKey(i: StatusInput): string {
  const s = i.snapshot;
  return [
    s.battery?.charging ?? '?',
    s.battery?.plugged ?? '?',
    s.screenOn ?? '?',
    i.screenMode,
    s.thermalStatus ?? '?',
    s.net?.type ?? '?',
    i.netPath ?? '?',
  ].join('|');
}

export interface EventState {
  started: boolean;
  lowAlerted: boolean;
  thermal: string | null;
  locked: boolean | null;
}

export const initialEventState = (): EventState => ({ started: false, lowAlerted: false, thermal: null, locked: null });

/** Rare moments of §3.8. Pure apart from the state object it updates; each kind fires once per episode. */
export function detectEvents(i: StatusInput, state: EventState, charge: ChargeTracker): NodeEventPayload[] {
  const out: NodeEventPayload[] = [];
  const s = i.snapshot;
  if (!state.started) {
    state.started = true;
    const e: NodeEventPayload = { kind: 'app_started', reason: i.startReason };
    if (s.sinceBootS != null) (e as { since_boot_s?: number }).since_boot_s = Math.round(s.sinceBootS);
    out.push(e);
  }
  if (s.locked != null) {
    if (state.locked === true && s.locked === false) out.push({ kind: 'unlocked' });
    state.locked = s.locked;
  }
  if (s.thermalStatus != null) {
    if (state.thermal !== null && state.thermal !== s.thermalStatus) out.push({ kind: 'thermal', status: s.thermalStatus });
    state.thermal = s.thermalStatus;
  }
  const b = s.battery;
  if (b) {
    const pct = Math.round(b.pct);
    if (!b.charging && pct <= BATTERY_LOW_PCT && !state.lowAlerted) {
      state.lowAlerted = true;
      out.push({ kind: 'battery_low', pct });
    } else if (b.charging || pct > BATTERY_LOW_RESET_PCT) {
      state.lowAlerted = false;
    }
    const minutes = charge.highChargeAlert(i.nowMs);
    if (minutes !== null) out.push({ kind: 'charge_limit_exceeded', minutes });
  }
  return out;
}

export interface ReporterDeps {
  clock: Clock;
  /** Gather everything for one report; null when the app has nothing to report yet. */
  read: () => Promise<StatusInput | null>;
  /** `NodeChannel.emit`: outbox first, wire second. */
  emit: (topic: string, payload: unknown) => Promise<void>;
  /** Seconds between periodic reports (`config.status.interval_s`), read on every cycle. */
  intervalS: () => number;
  log?: (line: string) => void;
}

export class StatusReporter {
  private timer: unknown = null;
  private running = false;
  private lastSentAt = -Infinity;
  private lastKey = '';
  private pokeTimer: unknown = null;
  private readonly charge = new ChargeTracker();
  private readonly events = initialEventState();
  private busy: Promise<void> = Promise.resolve();

  constructor(private readonly d: ReporterDeps) {}

  start(): void {
    if (this.running) return;
    this.running = true;
    void this.tick(true);
    this.arm();
  }

  stop(): void {
    this.running = false;
    if (this.timer !== null) this.d.clock.clearTimeout(this.timer);
    if (this.pokeTimer !== null) this.d.clock.clearTimeout(this.pokeTimer);
    this.timer = this.pokeTimer = null;
  }

  /** Something changed (link came up, app state, network): report soon, but never more than once per 5 s. */
  poke(): void {
    if (!this.running || this.pokeTimer !== null) return;
    const wait = Math.max(0, this.lastSentAt + STATUS_MIN_GAP_MS - this.d.clock.now());
    this.pokeTimer = this.d.clock.setTimeout(() => {
      this.pokeTimer = null;
      void this.tick(true);
    }, wait);
  }

  private arm(): void {
    this.timer = this.d.clock.setTimeout(() => {
      this.timer = null;
      if (!this.running) return;
      void this.tick(false).finally(() => this.running && this.arm());
    }, STATUS_CHECK_MS);
  }

  /** One pass: collect, detect events, and send when due, changed, or forced. Public for tests. */
  tick(force: boolean): Promise<void> {
    this.busy = this.busy.then(() => this.pass(force)).catch((e) => this.d.log?.(`status error ${(e as Error)?.name ?? 'Error'}`));
    return this.busy;
  }

  private async pass(force: boolean): Promise<void> {
    const input = await this.d.read();
    if (!input || !this.running) return;
    const b = input.snapshot.battery;
    if (b) this.charge.record(input.nowMs, b.pct);
    for (const e of detectEvents(input, this.events, this.charge)) await this.d.emit(TOPIC_EVENT, e);
    const now = this.d.clock.now();
    const due = now - this.lastSentAt >= Math.max(5, this.d.intervalS()) * 1000;
    const key = changeKey(input);
    const changed = this.lastKey !== '' && key !== this.lastKey;
    if (!(force || due || changed)) return;
    if (now - this.lastSentAt < STATUS_MIN_GAP_MS) return;
    const payload = buildStatus(input, this.charge);
    if (!payload) {
      this.d.log?.('status skipped: no battery reading');
      return;
    }
    this.lastSentAt = now;
    this.lastKey = key;
    await this.d.emit(TOPIC_STATUS, payload);
  }
}
