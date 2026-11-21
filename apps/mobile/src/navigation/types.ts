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
  /** MP-N5: the desk face, full screen (`hermes-phone://desk`). Opened first when desk mode is on. */
  Desk: undefined;
};

export type ScreenProps<K extends keyof RootStackParamList> = NativeStackScreenProps<RootStackParamList, K>;
