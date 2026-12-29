/**
 * Deep links: `hermes-phone://<path>` must land in the right *tab* and, inside it, the right screen
 * of that tab's stack.
 *
 * The assertions run through React Navigation's own matcher (`getStateFromPath`), not a hand-rolled
 * imitation: the failure this test exists for is precisely "the config no longer matches the
 * navigator", which only the real matcher can see. A flat config would still parse `session/<id>`
 * into a `Chat` route — the tab bar has no such route, so the phone would drop the link silently.
 *
 * `RootNavigator.tsx` is the other half of the contract: screens of each stack are read from the
 * source and every link is checked against them, so a screen moved between stacks (or a typo in a
 * path) fails here instead of on a device.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { getStateFromPath } from '@react-navigation/core';
import { LINK_PREFIX, linkPath, linking } from './linking';
import { QUICK_ACTIONS, quickUrl } from './quick';

type Route = { name: string; params?: Record<string, unknown>; state?: NavState };
type NavState = { index?: number; routes: Route[] };

// `LinkingOptions['config']` is the same shape the container hands the matcher; the generic of
// `getStateFromPath` only wants the `screens` half of it.
type MatcherOptions = Parameters<typeof getStateFromPath>[1];
const options = linking.config as unknown as MatcherOptions;

const config = linking.config as {
  screens: Record<string, { screens: Record<string, unknown> }>;
};

/** [tab, screen, params] the URL resolves to — the focused route at each nesting level. */
const focused = (state?: NavState) => (state ? state.routes[state.index ?? state.routes.length - 1] : undefined);

function describeLink(url: string) {
  const path = linkPath(url);
  const state = path == null ? undefined : (getStateFromPath(path, options) as NavState | undefined);
  if (!state) return null;
  const tab = focused(state);
  const inner = focused(tab?.state);
  return { root: state, tabRoute: tab, tab: tab?.name ?? '', screen: inner?.name ?? '', params: inner?.params };
}

function resolve(url: string): [string, string, Record<string, unknown> | undefined] | null {
  const link = describeLink(url);
  return link ? [link.tab, link.screen, link.params] : null;
}

// ── the navigator, read from source ────────────────────────────────────────────────────────────
const navSource = readFileSync(
  decodeURIComponent(new URL('./RootNavigator.tsx', import.meta.url).pathname),
  'utf8',
);

function stackScreens(fn: string): string[] {
  // `(` not `()`: a stack may take props (HomeStack takes its first screen for desk mode).
  const start = navSource.indexOf(`function ${fn}(`);
  assert.ok(start > 0, `${fn} is not in RootNavigator.tsx`);
  const rest = navSource.slice(start);
  const next = rest.indexOf('\nfunction ', 10);
  const body = next === -1 ? rest : rest.slice(0, next);
  return [...body.matchAll(/<Stack\.Screen\s+name="(\w+)"/g)].map((m) => m[1]);
}

const STACKS = {
  Home: stackScreens('HomeStack'),
  Sessions: stackScreens('SessionsStack'),
  Tasks: stackScreens('TasksStack'),
  Cron: stackScreens('CronStack'),
  Settings: stackScreens('SettingsStack'),
} as const;

describe('linking config mirrors the tab navigator', () => {
  it('has one entry per tab, exactly the five the tab bar builds', () => {
    assert.deepEqual(Object.keys(config.screens).sort(), Object.keys(STACKS).sort());
  });

  it('links only screens that are registered in that tab’s stack', () => {
    for (const [tab, screens] of Object.entries(config.screens)) {
      const registered = STACKS[tab as keyof typeof STACKS];
      for (const screen of Object.keys(screens.screens)) {
        assert.ok(registered.includes(screen), `${tab} stack has no screen ${screen}`);
      }
    }
  });

  it('never links one screen from two tabs', () => {
    const seen = new Map<string, string>();
    for (const [tab, screens] of Object.entries(config.screens)) {
      for (const screen of Object.keys(screens.screens)) {
        assert.equal(seen.get(screen), undefined, `${screen} linked from ${seen.get(screen)} and ${tab}`);
        seen.set(screen, tab);
      }
    }
  });

  it('gives every tab a way in and links its first screen', () => {
    for (const [tab, registered] of Object.entries(STACKS)) {
      assert.ok(config.screens[tab], `tab ${tab} has no linking entry`);
      assert.ok(
        registered[0] in config.screens[tab].screens,
        `${tab}'s start screen ${registered[0]} is not linked`,
      );
    }
  });
});

describe('deep links resolve to tab + stack', () => {
  const cases: [string, [string, string, Record<string, unknown> | undefined]][] = [
    ['hermes-phone://home', ['Home', 'Home', undefined]],
    ['hermes-phone://search', ['Home', 'Search', undefined]],
    ['hermes-phone://memory', ['Home', 'Memory', undefined]],
    ['hermes-phone://projects', ['Home', 'Projects', undefined]],
    ['hermes-phone://project/hermes-phone', ['Home', 'Project', { slug: 'hermes-phone' }]],
    ['hermes-phone://project/hermes-phone/changes', ['Home', 'GitChanges', { slug: 'hermes-phone' }]],
    ['hermes-phone://mate', ['Home', 'Mate', undefined]],
    ['hermes-phone://mate/setup', ['Home', 'MateSetup', undefined]],
    // A session link is what a notification opens: the Чаты tab, with Chat on top of its stack.
    ['hermes-phone://session/abc123', ['Sessions', 'Chat', { sessionId: 'abc123' }]],
    // The query rides along as params (that is how a pairing link carries its address); extra keys
    // on a session link are the caller's business, Chat ignores them.
    ['hermes-phone://session/abc-1_2?from=push', ['Sessions', 'Chat', { sessionId: 'abc-1_2', from: 'push' }]],
    ['hermes-phone://sessions', ['Sessions', 'Sessions', undefined]],
    ['hermes-phone://tasks', ['Tasks', 'Tasks', undefined]],
    ['hermes-phone://tasks/hermes-phone/t_deeplinks', ['Tasks', 'TaskDetail', { board: 'hermes-phone', taskId: 't_deeplinks' }]],
    ['hermes-phone://cron', ['Cron', 'Cron', undefined]],
    ['hermes-phone://settings', ['Settings', 'Settings', undefined]],
    // The command reference is a screen of the Settings stack, not a tab.
    ['hermes-phone://commands', ['Settings', 'Commands', undefined]],
    [
      'hermes-phone://pair?hubUrl=https%3A%2F%2F10.0.0.2%3A8097&code=12345678&pairId=p1&name=PC',
      [
        'Settings',
        'Pair',
        { hubUrl: 'https://10.0.0.2:8097', code: '12345678', pairId: 'p1', name: 'PC' },
      ],
    ],
  ];

  for (const [url, want] of cases) {
    it(url, () => assert.deepEqual(resolve(url), want));
  }

  it('keeps the project and its changes apart', () => {
    assert.equal(resolve('hermes-phone://project/a/changes')?.[1], 'GitChanges');
    assert.equal(resolve('hermes-phone://project/a')?.[1], 'Project');
  });

  it('is case-insensitive about the scheme only', () => {
    assert.deepEqual(resolve('HERMES-PHONE://session/x'), ['Sessions', 'Chat', { sessionId: 'x' }]);
    assert.equal(resolve('hermes-phone://Session/x'), null);
  });
});

describe('a link leaves a back stack, so «назад» does not drop out of the app', () => {
  it('puts the tab’s root screen under the screen the link names', () => {
    const link = describeLink('hermes-phone://session/abc123')!;
    assert.deepEqual(link.tabRoute?.state?.routes.map((r) => r.name), ['Sessions', 'Chat']);
    assert.equal(link.tabRoute?.state?.index, 1);
  });

  it('puts Главная under every other tab, so the second back lands there', () => {
    for (const url of [
      'hermes-phone://session/abc123',
      'hermes-phone://tasks/e2e-board/t_1',
      'hermes-phone://cron',
      'hermes-phone://settings',
      'hermes-phone://pair?code=1',
    ]) {
      const link = describeLink(url)!;
      assert.deepEqual(link.root.routes.map((r) => r.name), ['Home', link.tab], url);
      assert.equal(link.root.index, 1, url);
    }
  });

  it('never stacks Главная on itself', () => {
    assert.deepEqual(describeLink('hermes-phone://search')!.root.routes.map((r) => r.name), ['Home']);
  });

  it('adds nothing when the link names the tab’s own root', () => {
    for (const url of ['hermes-phone://home', 'hermes-phone://sessions', 'hermes-phone://tasks', 'hermes-phone://cron', 'hermes-phone://settings']) {
      const link = describeLink(url)!;
      assert.deepEqual(link.tabRoute?.state?.routes.map((r) => r.name), [link.tab], url);
    }
  });
});

describe('quick links stay outside the linking config', () => {
  it('never matches a shortcut URL — they carry a fresh stamp and are routed by useQuickIntake', () => {
    for (const action of QUICK_ACTIONS) {
      const path = linkPath(quickUrl(action))!;
      assert.ok(path.startsWith('quick/'), path);
      assert.equal(getStateFromPath(path, linking.config), undefined, action);
    }
  });

  it('enters the Home tab and then Home’s own screen, carrying the action', () => {
    // Home is a tab holding a stack: params put on the tab route never reach HomeScreen, so the
    // intake has to name the screen inside the stack as well.
    const src = readFileSync(new URL('./useQuickIntake.ts', import.meta.url).pathname, 'utf8').replace(/\s+/g, ' ');
    assert.ok(src.includes(`nav.navigate('Home', { screen: 'Home', params: { quick, quickAt: Date.now() } })`), src);
  });
});

describe('taps that leave a screen’s own stack', () => {
  it('opens a chat through the Чаты tab instead of bubbling to a tab bar that has no Chat', () => {
    const src = readFileSync(new URL('../screens/HomeScreen.tsx', import.meta.url).pathname, 'utf8').replace(/\s+/g, ' ');
    assert.ok(
      src.includes(`tabBarOf(navigation)?.navigate('Sessions', { screen: 'Chat', params }`),
      'HomeScreen lost the nested navigate that makes «открыть чат» work from the Home tab',
    );
  });

  it('never names a screen that only another tab mounts', () => {
    // Each tab owns a stack, so a bare `navigate('Chat')` from Home's stack reaches the tab bar and
    // stops there: the press is swallowed with a dev warning nobody sees. Screens that really live
    // one tab over must call `tabBarOf(navigation)?.navigate(<tab>, { screen, params })`.
    const dead: string[] = [];
    // Screen name → file: `RootNavigator.tsx` pairs `<Stack.Screen name component>` with its imports.
    const imports = new Map<string, string>();
    for (const m of navSource.matchAll(/import \{ (\w+) \} from '\.\.\/screens\/(\w+)';/g)) {
      imports.set(m[1], m[2]);
    }
    const screenFile = new Map<string, string>();
    for (const m of navSource.matchAll(/<Stack\.Screen\s+name="(\w+)"\s+component=\{(\w+)\}/g)) {
      const file = imports.get(m[2]);
      if (file) screenFile.set(m[1], file);
    }
    for (const [tab, registered] of Object.entries(STACKS)) {
      for (const screen of registered) {
        const file = screenFile.get(screen);
        assert.ok(file, `${screen} is registered but not imported in RootNavigator.tsx`);
        const src = readFileSync(new URL(`../screens/${file}.tsx`, import.meta.url).pathname, 'utf8').replace(
          /\/\*[\s\S]*?\*\//g,
          '',
        );
        for (const m of src.matchAll(/navigation\.navigate\('(\w+)'/g)) {
          const target = m[1];
          if (target in STACKS) continue; // a tab: the tab bar handles it
          const owner = Object.keys(STACKS).find((t) => (STACKS[t as keyof typeof STACKS] as readonly string[]).includes(target));
          if (owner && owner !== tab) dead.push(`${screen}.tsx → ${target} (lives in ${owner})`);
        }
      }
    }
    assert.deepEqual(dead, []);
  });
});

describe('linkPath', () => {
  it('strips the scheme and the slashes after it, keeping the query for the container', () => {
    assert.equal(linkPath('hermes-phone://sessions'), 'sessions');
    assert.equal(linkPath('  HERMES-PHONE:////session/a?x=1 '), 'session/a?x=1');
  });

  it('ignores links that are not ours', () => {
    for (const url of [null, undefined, '', 'https://example.com/session/1', 'hermes-phone:session/1']) {
      assert.equal(linkPath(url), null, String(url));
    }
  });

  it('agrees with the prefix the container is given', () => {
    assert.deepEqual(linking.prefixes, [LINK_PREFIX]);
  });
});
