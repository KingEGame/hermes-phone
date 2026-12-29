/**
 * Node config (§3.4): defaults, the per-key apply with `rejected`, and the cache that survives a restart.
 *
 * `applyConfig` is pure and atomic: it builds the whole next config first, key by key; a bad value keeps the
 * previous value for that key and lands in `rejected` (dotted path), an unknown key is ignored. Nothing is
 * stored until the caller persists the finished object.
 */
import { AUDIO, AUDIO_SOURCES, CONSENT_KEYS, isQuietHours, type NodeConfig } from './protocol';
import type { NodeOutbox } from './outbox';

export function defaultNodeConfig(): NodeConfig {
  return {
    consent: { mic: false, camera: false, sensors: false },
    quiet_hours: '',
    face: { caption: true },
    desk: {
      brightness_floor: 0.05,
      brightness_night_max: 0.1,
      drift_px: 4,
      drift_period_s: 45,
      screen_off_when_away_s: 1800,
      screen_off_in_quiet_hours: true,
    },
    status: { interval_s: 60 },
    diag: { express_ack: false },
    charge: { limit_expected_pct: 80, warn_temp_c: 38 },
    thermal: { pause_heavy_above_c: 40 },
    audio: {
      source: 'voice_communication',
      aec: true,
      ns: true,
      agc: false,
      gate_start: 0.35,
      gate_stop: 0.25,
      preroll_ms: 480,
      hangover_ms: 2100,
      chunk_frames: 3,
      tts_gate: 0.6,
      tts_min_voiced_ms: 150,
      duck_db: -12,
      volume: 0.7,
    },
    presence: {
      period_present_s: 30,
      period_absent_s: 10,
      burst_frames: 5,
      pose_every: 3,
      pause_above_c: 40,
      resume_below_c: 38,
    },
  };
}

type Check = (v: unknown) => boolean;
const boolean: Check = (v) => typeof v === 'boolean';
const range =
  (lo: number, hi = Infinity): Check =>
  (v) =>
    typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi;
const integer =
  (lo: number, hi: number): Check =>
  (v) =>
    typeof v === 'number' && Number.isInteger(v) && v >= lo && v <= hi;
const oneOf =
  (allowed: readonly string[]): Check =>
  (v) =>
    typeof v === 'string' && allowed.includes(v);

/** group → key → validator. The ranges are the ones the gateway validates with (`node_protocol.py`). */
const SCHEMA: Record<string, Record<string, Check>> = {
  face: { caption: boolean },
  desk: {
    brightness_floor: range(0, 1),
    brightness_night_max: range(0, 1),
    drift_px: range(0, 100),
    drift_period_s: range(1),
    screen_off_when_away_s: range(0),
    screen_off_in_quiet_hours: boolean,
  },
  status: { interval_s: integer(5, 3600) },
  diag: { express_ack: boolean },
  charge: { limit_expected_pct: range(0, 100), warn_temp_c: range(0, 100) },
  thermal: { pause_heavy_above_c: range(0, 100) },
  audio: {
    source: oneOf(AUDIO_SOURCES),
    aec: boolean,
    ns: boolean,
    agc: boolean,
    gate_start: range(0, 1),
    gate_stop: range(0, 1),
    preroll_ms: integer(0, 5000),
    hangover_ms: integer(0, 10000),
    chunk_frames: integer(1, AUDIO.CHUNK_MAX_FRAMES),
    tts_gate: range(0, 1),
    tts_min_voiced_ms: integer(0, 2000),
    duck_db: range(-60, 0),
    volume: range(0, 1),
  },
  // The gateway's ranges (`node_protocol.py` config.presence.*).
  presence: {
    period_present_s: integer(1, 3600),
    period_absent_s: integer(1, 3600),
    burst_frames: integer(1, 30),
    pose_every: integer(1, 100),
    pause_above_c: range(0, 100),
    resume_below_c: range(0, 100),
  },
};

export interface ApplyResult {
  config: NodeConfig;
  rejected: string[];
  /** Consent flags that were true and are false now: the sensor must stop BEFORE the ack (§3.4). */
  revoked: Array<(typeof CONSENT_KEYS)[number]>;
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function applyConfig(previous: NodeConfig, incoming: unknown): ApplyResult {
  const next = JSON.parse(JSON.stringify(previous)) as NodeConfig; // Hermes has no structuredClone
  const rejected: string[] = [];
  const raw = isObj(incoming) ? incoming : {};

  const consent = raw.consent;
  if (consent !== undefined) {
    if (!isObj(consent)) rejected.push('consent');
    else {
      for (const k of CONSENT_KEYS) {
        if (!(k in consent)) continue;
        if (typeof consent[k] === 'boolean') next.consent[k] = consent[k] as boolean;
        else rejected.push(`consent.${k}`);
      }
    }
  }

  if (raw.quiet_hours !== undefined) {
    const q = raw.quiet_hours;
    if (typeof q === 'string' && (q === '' || isQuietHours(q))) next.quiet_hours = q;
    else rejected.push('quiet_hours');
  }

  for (const [group, keys] of Object.entries(SCHEMA)) {
    const block = raw[group];
    if (block === undefined) continue;
    if (!isObj(block)) {
      rejected.push(group);
      continue;
    }
    const target = (next as unknown as Record<string, Record<string, unknown>>)[group]!;
    for (const [key, check] of Object.entries(keys)) {
      if (!(key in block)) continue;
      if (check(block[key])) target[key] = block[key];
      else rejected.push(`${group}.${key}`);
    }
  }

  const revoked = CONSENT_KEYS.filter((k) => previous.consent[k] && !next.consent[k]);
  return { config: next, rejected, revoked };
}

export interface CachedConfig {
  version: number;
  config: NodeConfig;
}

export interface ConfigStore {
  load(): Promise<CachedConfig | null>;
  save(c: CachedConfig): Promise<void>;
}

const META_KEY = 'config';

/** Cache a config in the outbox database's meta table (one SQLite file, one place to wipe). */
export function metaConfigStore(outbox: Pick<NodeOutbox, 'getMeta' | 'setMeta'>): ConfigStore {
  return {
    async load() {
      const raw = await outbox.getMeta(META_KEY);
      if (!raw) return null;
      try {
        const v = JSON.parse(raw) as { version?: unknown; config?: unknown };
        if (typeof v.version !== 'number' || !Number.isInteger(v.version) || v.version < 0) return null;
        // Re-run the cached object through the same rules: an old build's cache can never smuggle in a bad value.
        const { config } = applyConfig(defaultNodeConfig(), v.config);
        return { version: v.version, config };
      } catch {
        return null;
      }
    },
    async save(c) {
      await outbox.setMeta(META_KEY, JSON.stringify(c));
    },
  };
}

/** `HH:MM-HH:MM`, half-open, may wrap midnight (`expression.py:182-201`). `minutes` = minutes since local midnight. */
export function inQuietHours(quiet: string, minutes: number): boolean {
  if (!isQuietHours(quiet)) return false;
  const [a, b] = quiet.split('-') as [string, string];
  const toMin = (s: string) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3, 5));
  const start = toMin(a);
  const end = toMin(b);
  if (start === end) return false;
  return start < end ? minutes >= start && minutes < end : minutes >= start || minutes < end;
}
