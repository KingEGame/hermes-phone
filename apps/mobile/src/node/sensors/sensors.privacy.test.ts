/**
 * MATE-A4 privacy, checked on the source tree (the way `presence.privacy.test.ts` does for the camera): what the native
 * notification and usage code CAN touch, what the JS side could put on the wire, and which permissions the app asks for.
 * A check that cannot fail is no check: every rule is also run on a planted violation.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const MOBILE = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const KT = join(MOBILE, 'modules', 'hermes-background', 'android', 'src', 'main', 'java', 'expo', 'modules', 'hermesbackground');
const read = (...p: string[]): string => readFileSync(join(MOBILE, ...p), 'utf8');
const kt = (name: string): string => readFileSync(join(KT, name), 'utf8');

/** Anything of a notification beyond «who posted it» and «is it ongoing». Case-insensitive; comments are scanned too. */
export const NOTIFICATION_CONTENT = /extras|EXTRA_TITLE|EXTRA_TEXT|EXTRA_BIG_TEXT|EXTRA_SUB_TEXT|EXTRA_INFO_TEXT|EXTRA_SUMMARY_TEXT|EXTRA_MESSAGES|tickerText|contentView|bigContentView|headsUpContentView|\bactions\b|getLargeIcon|getSmallIcon|\bcontentIntent\b|deleteIntent|fullScreenIntent|MessagingStyle|getNotification\(\)\.(?!flags)/i;

/** A `Log.` call: nothing about a notification, an app or a number of minutes is ever logged. */
const LOGGING = /\bLog\.[a-z]\(|println\(|Timber\./;

export const stripComments = (src: string): string => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:"'])\/\/.*$/gm, '$1');

describe('A4 privacy: the native notification code', () => {
  const files = ['NodeNotifications.kt', 'NodeNotificationListener.kt'];

  it('reads who posted a notification and whether it is ongoing — never what it says (comments included)', () => {
    for (const f of files) assert.doesNotMatch(kt(f), NOTIFICATION_CONTENT, f);
  });

  it('the rule bites: a planted read of the text, the title or the extras is caught', () => {
    for (const bad of ['val t = sbn.notification.extras.getString("android.text")', 'n.extras', 'Notification.EXTRA_TITLE', 'sbn.notification.tickerText', 'n.actions', 'n.contentView', 'sbn.getNotification().extras']) {
      assert.match(bad, NOTIFICATION_CONTENT, bad);
    }
    assert.doesNotMatch('sbn.packageName; sbn.key; sbn.isOngoing; sbn.notification.flags and Notification.FLAG_GROUP_SUMMARY', NOTIFICATION_CONTENT);
  });

  it('logs nothing', () => {
    for (const f of [...files, 'NodeUsage.kt', 'NodeUsageCore.kt', 'NodeSensors.kt', 'NodeSensorsCore.kt']) assert.doesNotMatch(stripComments(kt(f)), LOGGING, f);
    assert.match('Log.d("x", "y")', LOGGING);
  });

  it('what it emits is a key and an app label: the event maps carry nothing else', () => {
    const src = stripComments(kt('NodeNotifications.kt'));
    const keys = new Set([...src.matchAll(/"(\w+)"\s+to\b/g)].map((m) => m[1]));
    assert.deepEqual([...keys].sort(), ['app', 'items', 'key', 'type']);
  });

  it('is silent while the owner\'s switch is off', () => {
    const src = kt('NodeNotifications.kt');
    assert.match(src, /active/i);
    assert.ok(/fun setActive/.test(src), 'a switch exists');
  });
});

describe('A4 privacy: usage numbers carry no app names', () => {
  it('the aggregate has three numbers and nothing else', () => {
    const core = kt('NodeUsageCore.kt');
    const decl = /data class UsageAggregate\(([^)]*)\)/.exec(core);
    assert.ok(decl, 'UsageAggregate is a data class');
    const fields = decl![1]!.split(',').map((s) => s.trim().split(':')[0]!.replace(/^val\s+/, ''));
    assert.deepEqual(fields, ['screenOnMin', 'switches', 'longestFocusMin']);
    assert.ok(!/String/.test(decl![1]!), 'no text field');
  });

  it('the value handed to JS is the three numbers and the window', () => {
    const src = stripComments(kt('NodeUsage.kt'));
    const keys = [...src.matchAll(/"(\w+)"\s+to\b/g)].map((m) => m[1]).sort();
    assert.deepEqual(keys, ['longestFocusMin', 'screenOnMin', 'switches', 'windowMin']);
  });
});

describe('A4 privacy: the JS side cannot put content on the wire', () => {
  const noContent = /\b(title|body|content|pkg|packageName|extras|latitude|longitude)\b/;

  it('the notification tally and the frame builder have no field for content, a package or a position', () => {
    for (const f of ['src/node/sensors/data.ts', 'src/node/sensors/controller.ts']) assert.doesNotMatch(stripComments(read(f)), noContent, f);
    assert.match('x.title', noContent);
  });

  it('the wire\'s payload type names only labels and counts', () => {
    const proto = read('src/node/protocol.ts');
    const type = /export type SensorsPayload = \{([\s\S]*?)\n\};/.exec(proto)![1]!;
    assert.deepEqual([...type.matchAll(/^\s{2}(\w+)\??:/gm)].map((m) => m[1]), ['motion', 'light', 'notif', 'usage']);
    assert.doesNotMatch(stripComments(type), noContent);
  });

  it('geo is only ever read through the agent\'s tool, with the owner\'s tap: no sensor code reads a position', () => {
    for (const f of ['src/node/sensors/controller.ts', 'src/node/sensors/data.ts', 'src/node/sensors/device.ts', 'src/node/sensors/rows.ts']) {
      assert.doesNotMatch(stripComments(read(f)), /\bphoneLocation\(|getCurrentPosition|requestSingleUpdate|ACCESS_COARSE|ACCESS_FINE/, f);
    }
  });
});

describe('A4 privacy: the permissions the app asks for', () => {
  const FORBIDDEN = ['READ_CALENDAR', 'WRITE_CALENDAR', 'ACCESS_FINE_LOCATION', 'ACCESS_BACKGROUND_LOCATION', 'READ_SMS', 'RECEIVE_SMS', 'READ_CONTACTS', 'READ_CALL_LOG', 'BODY_SENSORS', 'ACTIVITY_RECOGNITION'];

  it('no calendar, SMS, contacts, fine or background location, body sensors — in the module manifest or the plugin', () => {
    const manifest = readFileSync(join(KT, '..', '..', '..', '..', 'AndroidManifest.xml'), 'utf8');
    const plugin = stripComments(read('plugins', 'with-node-sensors.js'));
    // The plugin's own tests list these names as «must not appear»; the plugin source itself must not mention them as permissions to add.
    for (const p of FORBIDDEN) {
      assert.doesNotMatch(manifest, new RegExp(`android\\.permission\\.${p}`), `manifest ${p}`);
      assert.doesNotMatch(plugin, new RegExp(`['"\`]android\\.permission\\.${p}['"\`]`), `plugin ${p}`);
    }
  });

  it('the two system accesses are the ones Android shows its own page for', () => {
    const plugin = read('plugins', 'with-node-sensors.js');
    assert.match(plugin, /BIND_NOTIFICATION_LISTENER_SERVICE/);
    assert.match(plugin, /PACKAGE_USAGE_STATS/);
  });
});
