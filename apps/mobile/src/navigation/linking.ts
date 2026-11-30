/**
 * Deep links: `hermes-phone://` → the tab the screen lives in, then the stack inside it.
 *
 * The app's root navigator is a tab bar, and every tab owns its own stack. React Navigation matches
 * a URL against the config of the navigator it is given, so a *flat* config can only reach the five
 * tab names: `hermes-phone://session/<id>` would have "matched" a `Chat` route the tab bar does not
 * have and been dropped, and a session link opened from a notification would silently do nothing.
 * The `screens` tree below mirrors `RootNavigator.tsx` exactly (tab → stack → screen) for the same
 * reason `quick.ts` mirrors `plugins/shortcuts.js`: a renamed path then fails `linking.test.ts`
 * instead of failing on a phone in someone's hand.
 *
 * Quick-action links (`hermes-phone://quick/…`) are deliberately *not* here — they carry a fresh
 * `quickAt` stamp and are consumed by `useQuickIntake` before/after React Navigation sees them.
 * The test pins that: if the config ever swallowed `quick/…`, the shortcut would open Home and stop.
 */
import type { LinkingOptions } from '@react-navigation/native';
import type { RootTabParamList } from './types';

export const LINK_PREFIX = 'hermes-phone://';

/**
 * The part of a URL React Navigation matches on: scheme, then the path — query kept, because the
 * container turns `?hubUrl=…&code=…` into screen params itself (it is how a pairing link carries the
 * PC's address). null for anything that is not one of our links.
 */
export function linkPath(url: string | null | undefined): string | null {
  if (!url) return null;
  const trimmed = url.trim();
  if (!trimmed.toLowerCase().startsWith(LINK_PREFIX)) return null;
  return trimmed.slice(LINK_PREFIX.length).replace(/^\/+/, '');
}

export const linking: LinkingOptions<RootTabParamList> = {
  prefixes: [LINK_PREFIX],
  config: {
    /**
     * A link to a nested screen leaves the tab bar's first tab underneath it, so «назад» from a
     * session opened by a notification lands on Чаты (then Главная) instead of dropping the user
     * out of the app. React Navigation only builds that back stack for the levels that name their
     * initial route — hence `initialRouteName` at the root and in every tab below.
     */
    initialRouteName: 'Home',
    screens: {
      // Главная: дашборд, поиск, память, проекты и их диффы, зеркало Mate.
      Home: {
        initialRouteName: 'Home',
        screens: {
          Home: 'home',
          Search: 'search',
          Memory: 'memory',
          Projects: 'projects',
          Project: 'project/:slug',
          GitChanges: 'project/:slug/changes',
          Mate: 'mate',
          MateSetup: 'mate/setup',
          Desk: 'desk',
        },
      },
      // Чаты: список сессий и сам чат — `hermes-phone://session/<id>` из уведомления.
      Sessions: {
        initialRouteName: 'Sessions',
        screens: {
          Sessions: 'sessions',
          Chat: 'session/:sessionId',
        },
      },
      // Задачи: канбан и одна карточка.
      Tasks: {
        initialRouteName: 'Tasks',
        screens: {
          Tasks: 'tasks',
          TaskDetail: 'tasks/:board/:taskId',
        },
      },
      Cron: {
        initialRouteName: 'Cron',
        screens: {
          Cron: 'cron',
        },
      },
      // Настройки: привязка нового ПК приходит ссылкой из QR/PC (`pair?hubUrl=…&code=…`).
      Settings: {
        initialRouteName: 'Settings',
        screens: {
          Settings: 'settings',
          // The command reference has no tab of its own: it lives in this stack and the chat header
          // opens it through the tab bar (`tabBarOf` in ChatScreen).
          Commands: 'commands',
          Pair: 'pair',
        },
      },
    },
  },
};
