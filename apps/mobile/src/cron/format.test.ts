import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { jobKindLabel, jobStatus, lastRunLabel, nextRunIn, repeatLabel, statusLabel } from './format';
import type { CronJob } from '../bridge/types';

const NOW = Date.parse('2026-11-19T12:00:00-05:00');

const job = (over: Partial<CronJob> = {}): CronJob => ({
  id: '7e811a7de748',
  name: 'nightly backup',
  schedule_display: 'every day at 3:00am',
  schedule: { kind: 'cron', expr: '0 3 * * *', display: 'every day at 3:00am' },
  next_run_at: '2026-11-20T03:00:00-05:00',
  enabled: true,
  paused_at: null,
  last_run_at: '2026-11-19T03:00:35-05:00',
  last_status: 'ok',
  repeat: { times: null, completed: 64 },
  script: 'backup.sh',
  no_agent: true,
  ...over,
});

describe('job status badge', () => {
  it('a running job is active', () => {
    assert.equal(jobStatus(job()), 'active');
    assert.equal(statusLabel('active'), 'Active');
  });

  it('paused wins over everything, including a failed last run', () => {
    assert.equal(jobStatus(job({ enabled: false, paused_at: '2026-11-18T21:00:00-05:00' })), 'paused');
    assert.equal(jobStatus(job({ paused_at: '2026-11-18T21:00:00-05:00', last_status: 'error' })), 'paused');
    assert.equal(statusLabel('paused'), 'Paused');
  });

  it('a one-shot that used up its repeats is finished, not active', () => {
    assert.equal(jobStatus(job({ repeat: { times: 1, completed: 1 } })), 'finished');
    assert.equal(statusLabel('finished'), 'Finished');
  });

  it('a partly-done one-shot is still active', () => {
    assert.equal(jobStatus(job({ repeat: { times: 3, completed: 2 } })), 'active');
  });

  it("the scheduler's failure verdicts show as failing", () => {
    for (const status of ['error', 'delivery_failed', 'timeout', 'ERROR']) {
      assert.equal(jobStatus(job({ last_status: status })), 'failing', status);
      assert.equal(statusLabel('failing'), 'Failing');
    }
  });

  it('an unknown or absent verdict is not a failure', () => {
    assert.equal(jobStatus(job({ last_status: null })), 'active');
    assert.equal(jobStatus(job({ last_status: '' })), 'active');
    assert.equal(jobStatus(job({ last_status: 'ok' })), 'active');
    assert.equal(jobStatus(job({ last_status: 'weird_new_state' })), 'active');
  });
});

describe('next run', () => {
  it('counts down from the PC stamp', () => {
    assert.equal(nextRunIn('2026-11-19T12:00:30-05:00', NOW), 'in 30s');
    assert.equal(nextRunIn('2026-11-19T12:12:00-05:00', NOW), 'in 12m');
    assert.equal(nextRunIn('2026-11-19T16:00:00-05:00', NOW), 'in 4h');
    assert.equal(nextRunIn('2026-11-22T12:00:00-05:00', NOW), 'in 3d');
  });

  it('a stamp in the past is "due now", never a negative count', () => {
    assert.equal(nextRunIn('2026-11-19T11:59:00-05:00', NOW), 'due now');
    assert.equal(nextRunIn('2026-11-19T12:00:00-05:00', NOW), 'due now');
  });

  it('nothing to count down to stays empty', () => {
    assert.equal(nextRunIn(null, NOW), null);
    assert.equal(nextRunIn(undefined, NOW), null);
    assert.equal(nextRunIn('not-a-date', NOW), null);
  });
});

describe('repeat and last run', () => {
  it('an endless job shows no repeat noise', () => {
    assert.equal(repeatLabel(job()), null);
    assert.equal(repeatLabel(job({ repeat: null })), null);
  });

  it('a limited job shows the budget it has used', () => {
    assert.equal(repeatLabel(job({ repeat: { times: 5, completed: 2 } })), '2/5 runs');
    assert.equal(repeatLabel(job({ repeat: { times: 1, completed: 0 } })), '0/1 runs');
  });

  it('the last run keeps the scheduler’s own verdict', () => {
    assert.equal(lastRunLabel(job(), NOW), 'ran 9h ago · ok');
    assert.equal(lastRunLabel(job({ last_status: 'error' }), NOW), 'ran 9h ago · error');
    assert.equal(lastRunLabel(job({ last_status: null }), NOW), 'ran 9h ago');
  });

  it('a job that never ran says so instead of inventing a time', () => {
    assert.equal(lastRunLabel(job({ last_run_at: null, last_status: null }), NOW), 'never ran');
    assert.equal(lastRunLabel(job({ last_run_at: 'nonsense' }), NOW), 'never ran');
  });
});

describe('job kind', () => {
  it('names the script mode the PC uses', () => {
    assert.equal(jobKindLabel(job()), 'script · backup.sh');
    assert.equal(jobKindLabel(job({ no_agent: false })), 'agent + backup.sh');
    assert.equal(jobKindLabel(job({ script: null })), 'Hermes agent');
  });
});
