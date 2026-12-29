/**
 * The owner's sensor switches and the panel's live indicators (MATE-A4), as one small observable store. Pure: storage is an
 * injected key-value (the app passes the same secure store the other Mate flags live in), so the tests run on a Map.
 *
 * One store on purpose: the node provider writes the pause and the indicators, the panel writes the flags, and the phone
 * tools (which run on the bridge socket, outside the node channel) read the flags and the pause to answer `denied`.
 */
import type { KV } from '../../bridge/pairing';
import type { SensorViews } from './controller';
import { EMPTY_VIEWS } from './controller';
import { NO_SENSOR_CONSENT, SENSOR_CONSENT_KEY, SENSOR_IDS, parseSensorConsent, sensorGate, serializeSensorConsent, type GateResult, type SensorConsent, type SensorId } from './gate';

export class SensorPrefs {
  private consent: SensorConsent | null = null;
  /** `undefined` until the pause has been read (fail closed: nothing is allowed while it is unknown), then the end or null. */
  private paused: number | null | undefined = undefined;
  private views: SensorViews = EMPTY_VIEWS;
  private loading: Promise<void> | null = null;
  private readonly listeners = new Set<() => void>();

  constructor(private readonly kv: KV) {}

  /** Read the saved flags once. A key that cannot be read is «never asked»: off. Until this has finished, nothing is allowed. */
  load(): Promise<void> {
    this.loading ??= (async () => {
      const next: SensorConsent = { ...NO_SENSOR_CONSENT };
      await Promise.all(
        SENSOR_IDS.map(async (id) => {
          try {
            next[id] = parseSensorConsent(await this.kv.get(SENSOR_CONSENT_KEY[id]));
          } catch {
            next[id] = null;
          }
        }),
      );
      // A flag the owner flipped while the read was in flight wins over the old stored value.
      this.consent = this.consent ? { ...next, ...definedOnly(this.consent) } : next;
      this.emit();
    })();
    return this.loading;
  }

  /** The flags, or null while they have not been read. */
  getConsent(): SensorConsent | null {
    return this.consent;
  }

  /** The owner flips one switch. The in-memory flag moves first (a withdrawal takes effect within a second); then it is saved. */
  async setConsent(id: SensorId, on: boolean | null): Promise<void> {
    this.consent = { ...(this.consent ?? NO_SENSOR_CONSENT), [id]: on };
    this.emit();
    if (on === null) await this.kv.del(SENSOR_CONSENT_KEY[id]);
    else await this.kv.set(SENSOR_CONSENT_KEY[id], serializeSensorConsent(on));
  }

  getPausedUntil(): number | null {
    return this.paused ?? null;
  }

  /** The provider tells the store about «Пауза» (the end of the window, or null). The first call also means «now it is known». */
  setPausedUntil(until: number | null): void {
    if (until === this.paused) return;
    this.paused = until;
    this.emit();
  }

  getViews(): SensorViews {
    return this.views;
  }

  setViews(v: SensorViews): void {
    this.views = v;
    this.emit();
  }

  /** May this sensor (or the agent's tool behind it) act now? Quiet hours are the controller's business, not the tools'. */
  gate(id: SensorId, nowMs: number = Date.now()): GateResult {
    // An unknown pause is as bad as unread flags: a command that beats the first read is refused, not run.
    if (this.paused === undefined) return { allowed: false, why: 'unread' };
    return sensorGate(id, { consent: this.consent, pausedUntilMs: this.paused, nowMs, quiet: false });
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  private emit(): void {
    for (const l of [...this.listeners]) l();
  }
}

/** Only the flags somebody has set (non-null) — the part of an in-memory state that must survive a late read. */
function definedOnly(c: SensorConsent): Partial<SensorConsent> {
  const out: Partial<SensorConsent> = {};
  for (const id of SENSOR_IDS) if (c[id] !== null) out[id] = c[id];
  return out;
}
