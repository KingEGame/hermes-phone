import type { NavigatorScreenParams } from '@react-navigation/native';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import type { QuickAction } from './quick';

export type RootStackParamList = {
  /** Deep link / QR: `hermes-phone://pair?hubUrl=&code=&pairId=&name=` */
  Pair: { hubUrl?: string; code?: string; pairId?: string; name?: string } | undefined;
  /**
   * Dashboard — the app's start screen (status, «вас ждут», quick actions, last chats).
   * `quick`/`quickAt` carry a launcher shortcut (`hermes-phone://quick/…`): Home runs it once.
   */
  Home: { quick?: QuickAction; quickAt?: number } | undefined;
  /** «Все чаты»: every session on the PC. */
  Sessions: undefined;
  /** Search across every session on the PC (`GET /v1/search`). */
  Search: undefined;
  /** «Память»: what Hermes already knows about X — read-only search over the brain vault. */
  Memory: undefined;
  /** «Команды»: the PC's slash-command registry — grouped, searchable, tap copies a command. */
  Commands: undefined;
  Projects: undefined;
  Project: { slug: string; name?: string };
  /** «Изменения»: uncommitted files of a project folder (`GET /v1/git/status` + `/v1/git/diff`). */
  GitChanges: { slug: string; name?: string };
  /** Existing session (`sessionId`) or a phone chat that may not have a session yet (`chatId`). */
  Chat: {
    sessionId?: string;
    chatId?: string;
    title?: string;
    project?: string;
    dictate?: boolean;
    /** Fresh stamp from the wake word: open in «Разговор» once per stamp (`Date.now()`). */
    conversation?: number;
  };
  /** «Поделиться в Hermes»: text/photo shared from another app → pick a chat or project. */
  Share: { shareId?: string } | undefined;
  Settings: undefined;
  /** «Автоматизация»: the PC's scheduled jobs (`GET /v1/cron` + pause/resume/run). */
  Cron: undefined;
  /** «Задачи»: the PC's kanban boards (`GET /v1/kanban`), read-only. */
  Tasks: undefined;
  /** One card (`GET /v1/kanban/{board}/{task}`): description, last summary, comment timeline. */
  TaskDetail: { board: string; taskId: string; title?: string };
  Record: undefined;
  /** T15: Mate presence mirror — always-on status screen. */
  Mate: undefined;
  /** MATE-A2: the first-run wizard — what Mate does → Android permissions → Mate's consent (`hermes-phone://mate/setup`). */
  MateSetup: undefined;
  /** MP-N5: the desk face, full screen (`hermes-phone://desk`). Opened first when desk mode is on. */
  Desk: undefined;
};

export type ScreenProps<K extends keyof RootStackParamList> = NativeStackScreenProps<RootStackParamList, K>;

/**
 * The tab bar at the root of the app: five tabs, each a stack of its own.
 *
 * `RootStackParamList` above stays the flat list of every screen (it is what a screen's `navigation`
 * prop is typed with); these five lists say which stack a screen actually lives in, so a link or a
 * «open that chat» tap can name the tab it has to enter first. Keep them in sync with
 * `RootNavigator.tsx` — `linking.test.ts` fails if a link points at a screen its stack does not
 * have, or if one screen is linked from two tabs.
 */
export type HomeStackParamList = Pick<
  RootStackParamList,
  'Home' | 'Search' | 'Memory' | 'Projects' | 'Project' | 'GitChanges' | 'Mate' | 'MateSetup' | 'Desk'
>;

export type SessionsStackParamList = Pick<RootStackParamList, 'Sessions' | 'Chat' | 'Share' | 'Record'>;

export type TasksStackParamList = Pick<RootStackParamList, 'Tasks' | 'TaskDetail'>;

export type CronStackParamList = Pick<RootStackParamList, 'Cron'>;

export type SettingsStackParamList = Pick<RootStackParamList, 'Settings' | 'Pair' | 'Commands'>;

export type RootTabParamList = {
  Home: NavigatorScreenParams<HomeStackParamList>;
  Sessions: NavigatorScreenParams<SessionsStackParamList>;
  Tasks: NavigatorScreenParams<TasksStackParamList>;
  Cron: NavigatorScreenParams<CronStackParamList>;
  Settings: NavigatorScreenParams<SettingsStackParamList>;
};
