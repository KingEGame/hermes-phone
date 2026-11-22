const assert = require('node:assert/strict');
const { describe, it } = require('node:test');
const plugin = require('./with-node-sensors.js');
const { addNodeSensors, AUDIO_SERVICE, PRESENCE_SERVICE } = plugin;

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
