/**
 * The one live instance of the agent's phone tools (MATE-A3): the prompt store the screen draws, the owner's switch,
 * and the runner the bridge provider feeds. A module singleton on purpose (like `liveFace`): the socket handler in
 * `BridgeProvider` and the host component must see the same state without a second store.
 */
import { deviceKV } from '../bridge/pairing.device';
import { gateWhyText } from '../node/sensors/gate';
import { liveSensors } from '../node/sensors/live';
import { availableTools, deviceDeps } from './device';
import { PHONE_TOOLS_KEY, parsePhoneToolsEnabled, serializePhoneToolsEnabled } from './prefs';
import { PromptStore } from './prompts';
import { advertise } from './protocol';
import { PhoneToolRunner, routePhoneEvent, type Send } from './runner';

export const phonePrompts = new PromptStore();

// null until the saved switch is read: a command that beats the read is refused, not run (fail closed).
let enabled: boolean | null = null;
let loaded = false;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

const runner = new PhoneToolRunner(
  deviceDeps(
    phonePrompts,
    () => enabled === true,
    // `geo` and `calendar` are the owner's switches in the Mate panel; the store answers «unread» until they are read (fail closed).
    (id) => {
      const g = liveSensors.gate(id);
      return { allowed: g.allowed, reason: gateWhyText(id, g.why) };
    },
  ),
);

async function load(): Promise<void> {
  if (loaded) return;
  loaded = true;
  try {
    enabled = parsePhoneToolsEnabled(await deviceKV.get(PHONE_TOOLS_KEY));
  } catch {
    enabled = true;
  }
  emit();
}
void load();

export const livePhoneTools = {
  isEnabled: () => enabled !== false,
  async setEnabled(on: boolean): Promise<void> {
    enabled = on;
    if (!on) phonePrompts.dismissAll(); // a question already on screen is withdrawn with the switch
    emit();
    await deviceKV.set(PHONE_TOOLS_KEY, serializePhoneToolsEnabled(on));
  },
  subscribe(fn: () => void): () => void {
    listeners.add(fn);
    return () => {
      listeners.delete(fn);
    };
  },
  /** `client.hello.phoneTools`: advertised even when the switch is off — the agent then hears `denied`, not «offline». */
  advertised: () => advertise(availableTools()),
  /** A `phone.cmd` frame from the bridge socket; true when it was one (handled, or refused as unreadable). */
  route: (ev: unknown, send: Send): boolean => routePhoneEvent(runner, ev, send),
};
