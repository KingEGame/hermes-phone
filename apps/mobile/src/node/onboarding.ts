/**
 * The first-run wizard of Mate («Мастер первого запуска»), as pure functions: no React, no native, no storage.
 *
 * Three screens: what Mate does → the Android permissions → Mate's own consent. The screen
 * (`screens/MateSetupScreen.tsx`) draws what these functions say; `NodeProvider` stores what `finishPlan` returns.
 *
 * Two locks, on purpose. The PC's config (`nodes.<name>.mic|camera.consent_ref`) is the owner's consent on the PC and
 * the phone cannot write it. What the wizard writes is the phone's own consent: `node_consent_mic|camera`. It can only
 * RESTRICT — `withLocalConsent` ANDs it with what the PC pushed — so a phone that says «нет» never listens or looks,
 * whatever the PC allows. A phone that was never asked (the key is absent) leaves the decision to the PC, as before.
 */

export type WizardStep = 'about' | 'permissions' | 'consent';
export const WIZARD_STEPS: readonly WizardStep[] = ['about', 'permissions', 'consent'];

export const stepIndex = (s: WizardStep): number => WIZARD_STEPS.indexOf(s);
export const nextStep = (s: WizardStep): WizardStep | null => WIZARD_STEPS[stepIndex(s) + 1] ?? null;
export const prevStep = (s: WizardStep): WizardStep | null => WIZARD_STEPS[stepIndex(s) - 1] ?? null;

export const STEP_TITLE: Record<WizardStep, string> = {
  about: 'Что делает Mate',
  permissions: 'Разрешения Android',
  consent: 'Согласие',
};

// ── step 1: what Mate does ─────────────────────────────────────────────────────────────────────────────────────────

export interface AboutItem {
  id: 'face' | 'voice' | 'presence' | 'status';
  title: string;
  text: string;
}

export const ABOUT_ITEMS: readonly AboutItem[] = [
  { id: 'face', title: 'Лицо и сообщения', text: 'Mate живёт на экране телефона: лицо, её вопросы с кнопками ответа, настольный режим.' },
  { id: 'voice', title: 'Слушает и говорит', text: 'Микрофон ждёт «Мейт» и передаёт речь на ПК. Отвечает она через динамик телефона.' },
  { id: 'presence', title: 'Видит, что ты рядом', text: 'Передняя камера только определяет, сидит ли кто-то за столом. Кадры остаются в телефоне.' },
  { id: 'status', title: 'Следит за телефоном', text: 'Заряд, температура и сеть уходят на ПК — Mate не даст телефону перегреться.' },
];

// ── step 2: Android permissions ────────────────────────────────────────────────────────────────────────────────────

export type PermissionId = 'mic' | 'camera' | 'notifications' | 'battery';
/**
 * `granted` · `denied` (not granted yet, Android will still ask) · `blocked` (asked and «never ask again»: only the app's
 * settings page can change it) · `unknown` (not asked yet / Android cannot tell: the battery list).
 */
export type PermissionState = 'granted' | 'denied' | 'blocked' | 'unknown';
export type PermissionStates = Record<PermissionId, PermissionState>;

export const EMPTY_PERMISSIONS: PermissionStates = { mic: 'unknown', camera: 'unknown', notifications: 'unknown', battery: 'unknown' };

export interface PermissionSpec {
  id: PermissionId;
  label: string;
  why: string;
  /** The sensor this permission belongs to, when it has a consent below. */
  sensor: SensorKey | null;
}

export const PERMISSION_SPECS: readonly PermissionSpec[] = [
  { id: 'mic', label: 'Микрофон', why: 'слушать «Мейт» и передавать речь на ПК', sensor: 'mic' },
  { id: 'camera', label: 'Камера', why: 'видеть, что ты за столом (только метки, не кадры)', sensor: 'camera' },
  { id: 'notifications', label: 'Уведомления', why: 'вопросы Mate и «Mate не отвечает», когда приложение закрыто', sensor: null },
  { id: 'battery', label: 'Работа в фоне', why: 'не выключаться, пока экран погашен (исключение из оптимизации батареи)', sensor: null },
];

export type PermissionAction =
  /** Ask Android (the system dialog). */
  | 'request'
  /** Asked and refused for good: open the app's settings page. */
  | 'settings'
  /** The battery list: open it; Android cannot report back, so the owner marks it. */
  | 'battery'
  | 'none';

export interface PermissionRow {
  id: PermissionId;
  label: string;
  why: string;
  state: PermissionState;
  action: PermissionAction;
  /** Short status, Russian. */
  value: string;
  /** The row counts as done (granted, or — for the battery list — marked by the owner). */
  done: boolean;
}

/** What each permission row says and what its button does. */
export function permissionRows(states: PermissionStates): PermissionRow[] {
  return PERMISSION_SPECS.map((p) => {
    const state = states[p.id];
    const base = { id: p.id, label: p.label, why: p.why, state };
    if (p.id === 'battery') {
      // Android has no cheap way to ask «is this app exempt?»; `granted` here means «the owner said it is done».
      return state === 'granted'
        ? { ...base, action: 'battery' as const, value: 'отмечено', done: true }
        : { ...base, action: 'battery' as const, value: 'не проверено', done: false };
    }
    switch (state) {
      case 'granted':
        return { ...base, action: 'none' as const, value: 'разрешено', done: true };
      case 'blocked':
        return { ...base, action: 'settings' as const, value: 'запрещено в системе', done: false };
      case 'denied':
        return { ...base, action: 'request' as const, value: 'не разрешено', done: false };
      default:
        return { ...base, action: 'request' as const, value: 'не запрошено', done: false };
    }
  });
}

/** The permissions are all optional: Mate works without the camera, or without the background exemption. */
export const permissionsSummary = (states: PermissionStates): string => {
  const rows = permissionRows(states);
  const done = rows.filter((r) => r.done).length;
  return `${done} из ${rows.length}`;
};

// ── step 3: Mate's consent ─────────────────────────────────────────────────────────────────────────────────────────

export type SensorKey = 'mic' | 'camera';
export const SENSOR_KEYS: readonly SensorKey[] = ['mic', 'camera'];

/** The phone's own consent per sensor. `null` — never asked: the PC's consent decides alone (as before the wizard). */
export type LocalConsent = Record<SensorKey, boolean | null>;
export const NO_LOCAL_CONSENT: LocalConsent = { mic: null, camera: null };

export const CONSENT_KEY: Record<SensorKey, string> = { mic: 'node_consent_mic', camera: 'node_consent_camera' };
export const ONBOARDED_KEY = 'node_onboarded';

/** Decision #127 in the owner's words, per sensor — what is on the screen next to the switch. */
export const CONSENT_TEXT: Record<SensorKey, { title: string; text: string }> = {
  mic: {
    title: 'Микрофон — слушать «Мейт»',
    text: 'Телефон слушает постоянно, но речь выделяет на самом телефоне (VAD): на ПК уходят только куски с голосом, для распознавания. Звук не записывается на телефон.',
  },
  camera: {
    title: 'Камера — видеть, что ты рядом',
    text: 'Передняя камера включается на несколько секунд и только на телефоне решает, есть ли кто-то за столом и как он сидит. Кадры не покидают телефон и не сохраняются: на ПК уходят только метки.',
  },
};
export const CONSENT_FOOTNOTE =
  'Решение Mate #127. Это согласие телефона: оно только запрещает. Датчик работает, лишь когда разрешено и здесь, и на ПК (nodes.<имя>.mic / .camera). Передумать можно в любой момент — «Настроить Mate» на пульте.';

/** A stored string → the consent it means: '1' yes, '0' no, anything else (absent, garbled) — never asked. */
export const parseConsent = (raw: string | null | undefined): boolean | null => (raw === '1' ? true : raw === '0' ? false : null);
export const serializeConsent = (v: boolean): string => (v ? '1' : '0');

/** A sensor's switch in the wizard: it can be turned on only once Android lets the app use it. */
export interface ConsentOption {
  sensor: SensorKey;
  title: string;
  text: string;
  /** The switch's value. */
  on: boolean;
  /** The switch can be turned on (the Android permission is granted). */
  available: boolean;
  /** Why it cannot, when it cannot. */
  hint: string | null;
}

const PERMISSION_OF: Record<SensorKey, PermissionId> = { mic: 'mic', camera: 'camera' };

/** The wizard's draft starts from what was saved: an explicit yes, or off. Consent is never on by default. */
export function consentDraft(saved: LocalConsent): Record<SensorKey, boolean> {
  return { mic: saved.mic === true, camera: saved.camera === true };
}

export function consentOptions(draft: Record<SensorKey, boolean>, perms: PermissionStates): ConsentOption[] {
  return SENSOR_KEYS.map((sensor) => {
    const available = perms[PERMISSION_OF[sensor]] === 'granted';
    return {
      sensor,
      ...CONSENT_TEXT[sensor],
      available,
      on: available && draft[sensor],
      hint: available ? null : 'Сначала разрешите в Android (предыдущий шаг).',
    };
  });
}

/** Flip one switch of the draft. A sensor Android does not allow stays off. */
export function toggleConsent(draft: Record<SensorKey, boolean>, sensor: SensorKey, on: boolean, perms: PermissionStates): Record<SensorKey, boolean> {
  return { ...draft, [sensor]: on && perms[PERMISSION_OF[sensor]] === 'granted' };
}

export interface FinishPlan {
  /** Written to `node_consent_*`: explicit yes/no for both sensors. */
  consent: Record<SensorKey, boolean>;
  /** Switch the node on (what the Settings card's switch does). */
  enable: true;
  /** Remember the wizard was done: it does not open by itself again. */
  onboarded: true;
}

/** What «Готово» stores. A consent without its permission is stored as «нет». */
export function finishPlan(draft: Record<SensorKey, boolean>, perms: PermissionStates): FinishPlan {
  return {
    consent: { mic: draft.mic && perms.mic === 'granted', camera: draft.camera && perms.camera === 'granted' },
    enable: true,
    onboarded: true,
  };
}

/** One line for the summary above the «Готово» button. */
export function consentSummary(c: Record<SensorKey, boolean>): string {
  return `Микрофон: ${c.mic ? 'да' : 'нет'} · Камера: ${c.camera ? 'да' : 'нет'}`;
}

/**
 * The node config with the phone's own consent laid over the PC's: a sensor the owner refused here is off, whatever the
 * PC allows; a sensor never asked about keeps the PC's value. It can never turn a consent ON. Pure; the microphone and the
 * camera read their config from this on every tick, so a change takes effect within a second.
 */
export function withLocalConsent<T extends { consent: Record<string, boolean> }>(cfg: T, local: LocalConsent): T {
  const refused = SENSOR_KEYS.filter((k) => local[k] === false && cfg.consent[k]);
  if (refused.length === 0) return cfg;
  const consent = { ...cfg.consent };
  for (const k of refused) consent[k] = false;
  return { ...cfg, consent };
}

// ── entry points ───────────────────────────────────────────────────────────────────────────────────────────────────

/** «Включить Mate» on the panel: the wizard the first time, the plain switch after it (the owner has been through it). */
export const enableEntry = (onboarded: boolean): 'wizard' | 'enable' => (onboarded ? 'enable' : 'wizard');

export interface AutoOpenInput {
  /** The saved switch and wizard flag are read. */
  ready: boolean;
  onboarded: boolean;
  /** The node is on already (set up from Settings before the wizard existed). */
  enabled: boolean;
  /** The wizard already opened by itself in this app run (the owner backed out of it). */
  alreadyOpened: boolean;
}

/** Does the Mate panel open the wizard by itself? Only on a first visit: never onboarded, node off, not already tried. */
export const shouldAutoOpen = (i: AutoOpenInput): boolean => i.ready && !i.onboarded && !i.enabled && !i.alreadyOpened;
