const assert = require('node:assert/strict');
const { describe, it } = require('node:test');
const plugin = require('./with-node-sensors.js');
const { addNodeSensors, AUDIO_SERVICE, PRESENCE_SERVICE, NOTIF_SERVICE, USAGE_PERMISSION } = plugin;

const manifest = (extra = {}) => ({
  manifest: {
    'uses-permission': [{ $: { 'android:name': 'android.permission.INTERNET' } }],
    application: [{ $: { 'android:name': '.MainApplication' }, activity: [{ $: { 'android:name': '.MainActivity' } }], ...extra }],
  },
});

const perms = (m) => m.manifest['uses-permission'].map((p) => p.$['android:name']);
const services = (m) => m.manifest.application[0].service ?? [];
const svc = (m, name) => services(m).find((s) => s.$['android:name'] === name);

describe('node sensors plugin', () => {
  it('declares the microphone service: type microphone, not exported, no intent filter', () => {
    const m = addNodeSensors(manifest());
    const s = svc(m, AUDIO_SERVICE);
    assert.ok(s, 'NodeAudioService is in the manifest');
    assert.equal(s.$['android:foregroundServiceType'], 'microphone');
    assert.equal(s.$['android:exported'], 'false');
    assert.equal(s['intent-filter'], undefined);
    assert.equal(AUDIO_SERVICE, 'expo.modules.hermesbackground.NodeAudioService');
  });

  it('adds RECORD_AUDIO and FOREGROUND_SERVICE_MICROPHONE and keeps what was there', () => {
    const p = perms(addNodeSensors(manifest()));
    assert.ok(p.includes('android.permission.INTERNET'));
    assert.ok(p.includes('android.permission.RECORD_AUDIO'));
    assert.ok(p.includes('android.permission.FOREGROUND_SERVICE_MICROPHONE'));
  });

  it('adds MODIFY_AUDIO_SETTINGS for the speaker route (MP-N16), once', () => {
    const p = perms(addNodeSensors(manifest()));
    assert.ok(p.includes('android.permission.MODIFY_AUDIO_SETTINGS'));
    assert.equal(p.filter((n) => n === 'android.permission.MODIFY_AUDIO_SETTINGS').length, 1);
  });

  it('is idempotent and does not double a permission the expo-audio plugin already added', () => {
    const m = manifest();
    m.manifest['uses-permission'].push({ $: { 'android:name': 'android.permission.RECORD_AUDIO' } });
    addNodeSensors(m);
    const once = JSON.stringify(m);
    addNodeSensors(m);
    assert.equal(JSON.stringify(m), once);
    assert.equal(perms(m).filter((n) => n === 'android.permission.RECORD_AUDIO').length, 1);
    assert.equal(services(m).filter((s) => s.$['android:name'] === AUDIO_SERVICE).length, 1);
  });

  it('replaces a stale service element instead of leaving an old foreground type behind', () => {
    const stale = { $: { 'android:name': AUDIO_SERVICE, 'android:exported': 'true', 'android:foregroundServiceType': 'dataSync' } };
    const m = addNodeSensors(manifest({ service: [stale] }));
    assert.equal(services(m).length, 1);
    assert.equal(svc(m, AUDIO_SERVICE).$['android:foregroundServiceType'], 'microphone');
    assert.equal(svc(m, AUDIO_SERVICE).$['android:exported'], 'false');
  });

  it('keeps the other services (the remoteMessaging bridge service) untouched', () => {
    const bridge = { $: { 'android:name': 'expo.modules.hermesbackground.HermesBridgeService', 'android:foregroundServiceType': 'remoteMessaging' } };
    const m = addNodeSensors(manifest({ service: [bridge] }));
    assert.equal(svc(m, bridge.$['android:name']), bridge);
  });

  it('declares no camera service and no camera permission until the presence service exists', () => {
    const m = addNodeSensors(manifest());
    assert.equal(svc(m, PRESENCE_SERVICE), undefined);
    assert.ok(!perms(m).includes('android.permission.FOREGROUND_SERVICE_CAMERA'));
    assert.ok(!perms(m).includes('android.permission.CAMERA'));
  });

  it('declares the camera service (type camera) and its permission when asked — one service per sensor', () => {
    const m = addNodeSensors(manifest(), { presence: true });
    assert.equal(svc(m, PRESENCE_SERVICE).$['android:foregroundServiceType'], 'camera');
    assert.equal(svc(m, PRESENCE_SERVICE).$['android:exported'], 'false');
    assert.equal(svc(m, AUDIO_SERVICE).$['android:foregroundServiceType'], 'microphone');
    assert.ok(perms(m).includes('android.permission.FOREGROUND_SERVICE_CAMERA'));
  });

  it('the presence service class is in the module now, so a prebuild declares it (and its permission)', () => {
    assert.equal(plugin.presenceServiceExists(), true);
  });

  it('adds no receiver, no boot action and no boot permission: sensors never start from a receiver', () => {
    const m = addNodeSensors(manifest(), { presence: true });
    const app = m.manifest.application[0];
    assert.equal(app.receiver, undefined);
    assert.ok(!perms(m).includes('android.permission.RECEIVE_BOOT_COMPLETED'));
    for (const s of services(m)) assert.equal(s['intent-filter'], undefined);
    assert.ok(!JSON.stringify(m).includes('BOOT_COMPLETED'));
  });

  it('throws without an application element, instead of silently shipping no service', () => {
    assert.throws(() => addNodeSensors({ manifest: {} }));
  });

  it('is a real plugin: a function the app config can list', () => {
    assert.equal(typeof plugin, 'function');
    assert.equal(typeof addNodeSensors, 'function');
  });
});

describe('MATE-A4: notification listener and usage stats', () => {
  const all = { presence: true, notifications: true, usage: true };
  const usagePerms = (m) => m.manifest['uses-permission'].filter((p) => p.$['android:name'] === USAGE_PERMISSION);

  it('declares the listener with the bind permission, exported, and the one intent filter', () => {
    const m = addNodeSensors(manifest(), all);
    const s = svc(m, NOTIF_SERVICE);
    assert.equal(NOTIF_SERVICE, 'expo.modules.hermesbackground.NodeNotificationListener');
    assert.ok(s);
    assert.equal(s.$['android:exported'], 'true');
    assert.equal(s.$['android:permission'], 'android.permission.BIND_NOTIFICATION_LISTENER_SERVICE');
    assert.ok(s.$['android:label']);
    assert.equal(s.$['android:foregroundServiceType'], undefined);
    assert.equal(s['intent-filter'].length, 1);
    assert.deepEqual(
      s['intent-filter'][0].action.map((a) => a.$['android:name']),
      ['android.service.notification.NotificationListenerService'],
    );
  });

  it('declares PACKAGE_USAGE_STATS once with tools:ignore, and the tools namespace on the root', () => {
    const m = addNodeSensors(manifest(), all);
    const u = usagePerms(m);
    assert.equal(u.length, 1);
    assert.equal(u[0].$['tools:ignore'], 'ProtectedPermissions');
    assert.equal(m.manifest.$['xmlns:tools'], 'http://schemas.android.com/tools');
  });

  it('keeps an existing root namespace declaration', () => {
    const m = manifest();
    m.manifest.$ = { 'xmlns:android': 'http://schemas.android.com/apk/res/android' };
    addNodeSensors(m, all);
    assert.equal(m.manifest.$['xmlns:android'], 'http://schemas.android.com/apk/res/android');
    assert.equal(m.manifest.$['xmlns:tools'], 'http://schemas.android.com/tools');
  });

  it('is idempotent and replaces a stale listener or usage element instead of adding another', () => {
    const m = manifest({ service: [{ $: { 'android:name': NOTIF_SERVICE, 'android:exported': 'false' } }] });
    m.manifest['uses-permission'].push({ $: { 'android:name': USAGE_PERMISSION } });
    addNodeSensors(m, all);
    const once = JSON.stringify(m);
    addNodeSensors(m, all);
    assert.equal(JSON.stringify(m), once);
    assert.equal(services(m).filter((s) => s.$['android:name'] === NOTIF_SERVICE).length, 1);
    assert.equal(svc(m, NOTIF_SERVICE).$['android:exported'], 'true');
    assert.equal(usagePerms(m).length, 1);
    assert.equal(usagePerms(m)[0].$['tools:ignore'], 'ProtectedPermissions');
  });

  it('declares neither unless asked (the classes must exist first)', () => {
    const m = addNodeSensors(manifest(), { presence: true });
    assert.equal(svc(m, NOTIF_SERVICE), undefined);
    assert.equal(usagePerms(m).length, 0);
    assert.equal(m.manifest.$, undefined);
  });

  it('both classes are in the module now, so a prebuild declares them', () => {
    assert.equal(plugin.notificationListenerExists(), true);
    assert.equal(plugin.usageReaderExists(), true);
  });

  it('leaves the existing services and permissions as they were', () => {
    const bridge = { $: { 'android:name': 'expo.modules.hermesbackground.HermesBridgeService', 'android:foregroundServiceType': 'remoteMessaging' } };
    const m = addNodeSensors(manifest({ service: [bridge] }), all);
    assert.equal(svc(m, bridge.$['android:name']), bridge);
    assert.equal(svc(m, AUDIO_SERVICE).$['android:foregroundServiceType'], 'microphone');
    assert.equal(svc(m, PRESENCE_SERVICE).$['android:foregroundServiceType'], 'camera');
    assert.ok(perms(m).includes('android.permission.INTERNET'));
    assert.ok(perms(m).includes('android.permission.RECORD_AUDIO'));
  });

  it("still no receiver and no boot action; the only intent filter is the listener's", () => {
    const m = addNodeSensors(manifest(), all);
    assert.equal(m.manifest.application[0].receiver, undefined);
    assert.ok(!perms(m).includes('android.permission.RECEIVE_BOOT_COMPLETED'));
    assert.ok(!JSON.stringify(m).includes('BOOT_COMPLETED'));
    for (const s of services(m)) {
      if (s.$['android:name'] !== NOTIF_SERVICE) assert.equal(s['intent-filter'], undefined);
    }
  });

  it('requests no calendar and no location permission (the calendar is an intent)', () => {
    const m = addNodeSensors(manifest(), all);
    const p = perms(m);
    for (const bad of ['READ_CALENDAR', 'WRITE_CALENDAR', 'ACCESS_FINE_LOCATION', 'ACCESS_COARSE_LOCATION', 'ACCESS_BACKGROUND_LOCATION']) {
      assert.ok(!p.includes(`android.permission.${bad}`), bad);
    }
    assert.ok(!/CALENDAR|LOCATION/.test(JSON.stringify(m)));
  });
});
