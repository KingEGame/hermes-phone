/**
 * Pure display helpers for the automation screen — unit-tested, no React.
 *
 * The PC owns the clock and the timezone (an ISO stamp with its own offset); the phone only turns
 * that stamp into "in 4h" and the scheduler's own `last_status` into a badge. Nothing here infers
 * a schedule or recomputes a run time — a wrong guess on the phone would be a lie about the PC.
 */
import type { CronJob } from '../bridge/types';
import { relativeTime } from '../bridge/format';

export type CronStatus = 'active' | 'paused' | 'finished' | 'failing';

const FAILING_STATUSES = new Set(['error', 'failed', 'failure', 'timeout', 'timed_out', 'delivery_failed', 'skipped']);

/**
 * One badge per row. Paused beats everything (a paused job is not "failing"), a one-shot that used
 * up its repeats is "finished" even if its last run was clean, and only then does the last verdict
 * matter. An unknown/absent status reads as plain active rather than inventing a problem.
 */
export function jobStatus(job: CronJob): CronStatus {
  if (!job.enabled || job.paused_at) return 'paused';
  const times = job.repeat?.times ?? null;
  if (times !== null && (job.repeat?.completed ?? 0) >= times) return 'finished';
  if (FAILING_STATUSES.has((job.last_status ?? '').toLowerCase())) return 'failing';
  return 'active';
}

export function statusLabel(status: CronStatus): string {
  switch (status) {
    case 'paused':
      return 'Paused';
    case 'finished':
      return 'Finished';
    case 'failing':
      return 'Failing';
    default:
      return 'Active';
  }
}

/**
 * Distance to the next run, from the PC's own stamp: "in 12m" / "in 4h" / "due now".
 * `null` when the PC says there is no next run (paused, finished, or no stamp at all).
 */
export function nextRunIn(iso: string | null | undefined, now = Date.now()): string | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return null;
  const s = Math.round((t - now) / 1000);
  if (s <= 0) return 'due now';
  if (s < 60) return `in ${s}s`;
  const m = Math.round(s / 60);
  if (m < 60) return `in ${m}m`;
  const h = Math.round(m / 60);
  if (h < 24) return `in ${h}h`;
  return `in ${Math.round(h / 24)}d`;
}

/** Repeat budget ("3/5 runs"); null for a job that repeats forever (the common case — no noise). */
export function repeatLabel(job: CronJob): string | null {
  const times = job.repeat?.times ?? null;
  if (times === null) return null;
  return `${job.repeat?.completed ?? 0}/${times} runs`;
}

/** "ran 3h ago · ok" / "ran 3h ago · error" / "never ran". */
export function lastRunLabel(job: CronJob, now = Date.now()): string {
  const rel = relativeTime(job.last_run_at, now);
  if (!rel) return 'never ran';
  const status = (job.last_status ?? '').trim();
  return status ? `ran ${rel} ago · ${status}` : `ran ${rel} ago`;
}

/** What the job actually does on the PC: its script (no-agent or prompt-enriching), else the agent. */
export function jobKindLabel(job: CronJob): string {
  if (!job.script) return 'Hermes agent';
  return job.no_agent ? `script · ${job.script}` : `agent + ${job.script}`;
}
