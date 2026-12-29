/**
 * MATE-A4: `channel.sendSensors` — a live frame only to a PC that said yes (the gateway lists `features.sensors`, the PC's
 * own `consent.sensors` is on, the link is live), on a fake socket.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { SENSORS_TOPIC, validateFrame, type SensorsPayload } from '../protocol';
import { fixture, makeRig, settle } from '../testkit';

const cfgAv = (consent: Record<string, boolean>, version: number) => ({
  ...fixture('node.config.av'),
  config_version: version,
  config: { ...fixture('node.config.av').config, consent },
});

async function live(features: Record<string, number> | undefined) {
  const rig = await makeRig({ extraCapabilities: ['sensors'] });
  await rig.ch.start();
  await settle();
  const sock = await rig.goLive(features ? { features } : {});
  return { rig, sock };
}

const payload: SensorsPayload = { motion: { state: 'held' }, light: { bucket: 'dim', lux: 20 } };

describe('channel.sendSensors', () => {
  it('the hello declares the capability; with the gateway\'s feature AND the PC\'s consent the frame goes out as a live frame', async () => {
    const { rig, sock } = await live({ sensors: 1 });
    assert.ok(sock.sent[0].capabilities.includes('sensors'));
    sock.recv(cfgAv({ mic: false, camera: false, sensors: true }, 7));
    await settle();
    assert.equal(rig.ch.sendSensors(payload), true);
    const f = sock.sent.filter((x) => x.topic === SENSORS_TOPIC);
    assert.equal(f.length, 1);
    assert.equal(f[0].live, true);
    assert.ok(!('seq' in f[0]), 'no seq: no outbox, no ack');
    assert.match(f[0].id, /^n-[0-9a-f]{8}-L000001$/);
    assert.deepEqual(f[0].payload, payload);
    validateFrame(f[0], 'node->gw');
    assert.equal((await rig.outbox.stats()).pending, 0, 'nothing queued');
  });

  it('a gateway that does not list features.sensors never gets one', async () => {
    const { rig, sock } = await live({ audio: 1 });
    sock.recv(cfgAv({ mic: false, camera: false, sensors: true }, 7));
    await settle();
    assert.equal(rig.ch.sendSensors(payload), false);
    assert.equal(sock.sent.filter((x) => x.topic === SENSORS_TOPIC).length, 0);
  });

  it('a PC whose consent for sensors is off never gets one, and once it withdraws, the next is refused', async () => {
    const { rig, sock } = await live({ sensors: 1 });
    assert.equal(rig.ch.sendSensors(payload), false, 'consent default is off');
    sock.recv(cfgAv({ mic: false, camera: false, sensors: true }, 7));
    await settle();
    assert.equal(rig.ch.sendSensors(payload), true);
    sock.recv(cfgAv({ mic: false, camera: false, sensors: false }, 8));
    await settle();
    assert.equal(rig.ch.sendSensors(payload), false);
  });

  it('no frame while the link is not live', async () => {
    const rig = await makeRig({ extraCapabilities: ['sensors'] });
    await rig.ch.start();
    await settle();
    assert.equal(rig.ch.sendSensors(payload), false);
  });
});
