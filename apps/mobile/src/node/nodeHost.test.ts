import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeNodeHost, pickNodeBase, silentAlertDue, SILENT_ALERT_MS } from './nodeHost';

test('normalizeNodeHost accepts hosts, urls and ports; empty follows the hub; junk is rejected', () => {
  assert.equal(normalizeNodeHost('node2.tail246b3f.ts.net'), 'https://node2.tail246b3f.ts.net');
  assert.equal(normalizeNodeHost(' https://Node2.tail246b3f.ts.net:8097/x '), 'https://node2.tail246b3f.ts.net');
  assert.equal(normalizeNodeHost('100.65.92.78'), 'https://100.65.92.78');
  assert.equal(normalizeNodeHost(''), null);
  assert.equal(normalizeNodeHost('   '), null);
  assert.equal(normalizeNodeHost('bad host!'), undefined);
  assert.equal(normalizeNodeHost('-x'), undefined);
});

test('pickNodeBase: the override wins and is the only address', () => {
  const base = { activeUrl: 'https://pc:8097', addresses: ['https://pc:8097', 'https://pc2:8097'] };
  assert.equal(pickNodeBase({ ...base, override: 'https://node2', attempt: 0 }), 'https://node2');
  assert.equal(pickNodeBase({ ...base, override: 'https://node2', attempt: 7 }), 'https://node2');
});

test('pickNodeBase: without an override it walks the hub addresses, active first, two tries each', () => {
  const a = { override: null, activeUrl: 'https://b', addresses: ['https://a', 'https://b'] };
  assert.deepEqual([0, 1, 2, 3, 4].map((n) => pickNodeBase({ ...a, attempt: n })), ['https://b', 'https://b', 'https://a', 'https://a', 'https://b']);
  assert.equal(pickNodeBase({ override: null, activeUrl: null, addresses: [], attempt: 0 }), null);
});

test('silentAlertDue fires at exactly five minutes of silence', () => {
  assert.equal(silentAlertDue(null, 1e9), false);
  assert.equal(silentAlertDue(1000, 1000 + SILENT_ALERT_MS - 1), false);
  assert.equal(silentAlertDue(1000, 1000 + SILENT_ALERT_MS), true);
});
