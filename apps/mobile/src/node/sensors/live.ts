/**
 * The one live instance of the sensor switches (MATE-A4): a module singleton, like `liveFace` and `livePhoneTools`, so the
 * node provider, the Mate panel and the agent's phone tools see the same state without a second store.
 */
import { deviceKV } from '../../bridge/pairing.device';
import { SensorPrefs } from './prefs';

export const liveSensors = new SensorPrefs(deviceKV);
void liveSensors.load();
