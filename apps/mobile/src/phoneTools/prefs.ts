/** The owner's switch for the agent's phone tools (MATE-A3). Pure; `live.ts` stores it. Default ON — an owner who
 * installs the app and pairs it wants `phone_notify` to work; the sensitive tools still ask on screen every time. */
export const PHONE_TOOLS_KEY = 'phone_tools_enabled';

/** A key that was never written (null) means ON; only an explicit '0' turns the tools off. */
export function parsePhoneToolsEnabled(raw: string | null | undefined): boolean {
  return raw !== '0';
}

export function serializePhoneToolsEnabled(on: boolean): string {
  return on ? '1' : '0';
}
