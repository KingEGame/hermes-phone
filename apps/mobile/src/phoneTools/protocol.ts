/**
 * The agent's phone tools — wire (MATE-A3). Spec: docs/superpowers/specs/2026-11-29-phone-mate-in-app-design.md (M2).
 *
 * The PC's agent calls `phone_notify|ask|speak|timer|open_url|location`; the bridge sends this phone a `phone.cmd`
 * frame on the bridge socket (`/v1/ws`). The phone answers `phone.ack` at once (so the PC can tell «delivered, the owner
 * is thinking» from «nobody home») and `phone.result` when it is done. Server side: server/phone_bridge/phone_tools.py.
 *
 * Pure: no React Native, no native module. The same file is what the tests run.
 */
import type { WsPhoneCmd } from '../bridge/types';

export const PHONE_TOOL_NAMES = ['notify', 'ask', 'speak', 'timer', 'open_url', 'location', 'alarm', 'event'] as const;
export type PhoneToolName = (typeof PHONE_TOOL_NAMES)[number];

/**
 * The sensor switch (MATE-A4) a tool answers to, when it has one: `geo` for the position, `calendar` for everything that
 * goes through the system clock or the calendar. Off, unread or paused → the command answers `denied`.
 */
export const TOOL_SENSOR: Partial<Record<PhoneToolName, 'geo' | 'calendar'>> = { location: 'geo', timer: 'calendar', alarm: 'calendar', event: 'calendar' };

/** What a phone may say about one command. `denied` = the owner (or their switch) said no: the agent must not retry. */
export type PhoneStatus = 'done' | 'denied' | 'dismissed' | 'unavailable' | 'needs_foreground' | 'failed';

export interface PhoneCmd {
  id: string;
  tool: PhoneToolName;
  args: Record<string, unknown>;
  /** The agent's patience, ms. */
  ttlMs: number;
}

export interface PhoneResult {
  ok: boolean;
  status: PhoneStatus;
  /** Merged into the agent's tool result on success. */
  result?: Record<string, unknown>;
  error?: string;
}

export const MAX_TTL_MS = 10 * 60_000;

/** A `phone.cmd` frame → a command, or null when it is not one this phone can read (unknown tool, no id…). */
export function parsePhoneCmd(ev: WsPhoneCmd | unknown): PhoneCmd | null {
  if (typeof ev !== 'object' || ev === null) return null;
  const f = ev as Record<string, unknown>;
  if (f.type !== 'phone.cmd' || typeof f.id !== 'string' || !f.id || f.id.length > 64) return null;
  if (typeof f.tool !== 'string' || !(PHONE_TOOL_NAMES as readonly string[]).includes(f.tool)) return null;
  const args = typeof f.args === 'object' && f.args !== null && !Array.isArray(f.args) ? (f.args as Record<string, unknown>) : {};
  const ttl = typeof f.ttlMs === 'number' && Number.isFinite(f.ttlMs) ? f.ttlMs : 0;
  return { id: f.id, tool: f.tool as PhoneToolName, args, ttlMs: Math.min(Math.max(ttl, 0), MAX_TTL_MS) };
}

export function ackFrame(id: string): Record<string, unknown> {
  return { type: 'phone.ack', id };
}

export function resultFrame(id: string, r: PhoneResult): Record<string, unknown> {
  const frame: Record<string, unknown> = { type: 'phone.result', id, ok: r.ok, status: r.status };
  if (r.result) frame.result = r.result;
  if (r.error) frame.error = r.error.slice(0, 300);
  return frame;
}

export const done = (result?: Record<string, unknown>): PhoneResult => ({ ok: true, status: 'done', ...(result ? { result } : {}) });
export const fail = (status: Exclude<PhoneStatus, 'done'>, error: string): PhoneResult => ({ ok: false, status, error });

/** `client.hello.phoneTools`: what THIS build can do (a tool the APK cannot do is never advertised → «offline» on the PC). */
export function advertise(available: ReadonlySet<PhoneToolName>): PhoneToolName[] {
  return PHONE_TOOL_NAMES.filter((t) => available.has(t));
}
