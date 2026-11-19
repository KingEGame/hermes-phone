/**
 * Where a share can go — pure, unit-tested; ShareScreen only renders this.
 *
 * Same mirror the rest of the app renders (`sessions` filled by the socket and `refreshSessions`),
 * so the screen costs no round-trip of its own and still lists something while the PC is offline.
 */
import type { MirrorState } from '../bridge/mirror';
import type { Session } from '../bridge/types';
import { sessionTitle } from '../bridge/format';
import { projectLine, projectRibbon, recentChats } from '../chat/home';

export interface ShareTarget {
  /** Stable React key and the key of the row that is mid-send. */
  key: string;
  kind: 'chat' | 'project' | 'new';
  title: string;
  subtitle: string;
  /** Existing session — send through `sendToSession`. */
  sessionId?: string;
  /** Phone chat of that session; kept so the Chat screen can open the same conversation. */
  chatId?: string;
  /** Project slug for `newChat(project)`. */
  project?: string;
  /** The mirrored row, so the screen can reuse SessionRow (badges, project, preview). */
  session?: Session;
}

export interface ShareTargets {
  /** A brand-new chat without a project. */
  fresh: ShareTarget;
  /** New chat inside a project (most recently active first). */
  projects: ShareTarget[];
  /** Recent conversations, newest first. */
  chats: ShareTarget[];
}

export const NEW_CHAT_TARGET: ShareTarget = {
  key: 'new',
  kind: 'new',
  title: 'Новый чат',
  subtitle: 'Без проекта',
};

export function shareTargets(st: MirrorState, now = Date.now(), limit = 5): ShareTargets {
  const chats = recentChats(st, limit, now).map<ShareTarget>((s) => ({
    key: `chat:${s.id}`,
    kind: 'chat',
    title: sessionTitle(s),
    subtitle: s.project?.name ?? (s.chatId ? 'Диалог с этого телефона' : 'Сессия на ПК'),
    sessionId: s.id,
    chatId: s.chatId ?? undefined,
    session: s,
  }));

  const projects = projectRibbon(st, now)
    .slice(0, limit)
    .map<ShareTarget>((p) => ({
      key: `project:${p.slug}`,
      kind: 'project',
      title: p.name,
      subtitle: `Новый чат в проекте · ${projectLine(p)}`,
      project: p.slug,
    }));

  return { fresh: NEW_CHAT_TARGET, projects, chats };
}

/** Everything worth listing: the fresh chat, projects, then recent conversations. */
export function shareTargetList(st: MirrorState, now = Date.now(), limit = 5): ShareTarget[] {
  const t = shareTargets(st, now, limit);
  return [t.fresh, ...t.projects, ...t.chats];
}
