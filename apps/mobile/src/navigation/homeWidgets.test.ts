/**
 * Home's PC widgets are pure rendering + two navigation calls, so what is worth pinning is the
 * wiring: each section must be guarded on «PC is live» AND «the list is non-empty» (the spec's
 * «секции не занимают место» / «офлайн секции отсутствуют»), and each tap must name the tab that
 * actually owns the screen — the tab bar has no Cron/Tasks route inside Home's own stack.
 *
 * The source scan is the same technique `linking.test.ts` uses for cross-tab taps: React
 * Navigation's types cannot see which stack a screen lives in, so a wrong target compiles and is
 * silently dropped at runtime.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

const home = readFileSync(new URL('../screens/HomeScreen.tsx', import.meta.url).pathname, 'utf8').replace(
  /\s+/g,
  ' ',
);

describe('Home widgets: sections appear only when they have something to say', () => {
  it('hides «Ближайшие задания» offline and when the scheduler is empty', () => {
    assert.ok(home.includes('{live && jobs.length ? ('), 'the jobs section is not guarded on live + non-empty');
  });

  it('hides «Активные задачи» offline and when the board has nothing active', () => {
    assert.ok(home.includes('{live && tasks.length ? ('), 'the tasks section is not guarded on live + non-empty');
  });

  it('asks the hook not to read the PC while it is unreachable', () => {
    assert.ok(
      home.includes('useHomeWidgets(bridge.client, { enabled: live, pcName: bridge.pairing.pcName })'),
      'the widgets hook no longer follows the connection state',
    );
  });

  it('caps both lists at three rows', () => {
    assert.ok(home.includes('upcomingJobs(widgets.jobs, now, 3)'), 'the jobs list lost its cap');
    assert.ok(home.includes('activeCards(widgets.cards, 3)'), 'the cards list lost its cap');
  });
});

describe('Home widgets: taps land in the tab that owns the screen', () => {
  it('opens the Авто tab from the jobs section', () => {
    assert.ok(
      home.includes(`tabBarOf(navigation)?.navigate('Cron', { screen: 'Cron' })`),
      'the jobs header/row no longer enters the Cron tab through the tab bar',
    );
  });

  it('opens the Задачи tab from the tasks section', () => {
    assert.ok(
      home.includes(`tabBarOf(navigation)?.navigate('Tasks', { screen: 'Tasks' })`),
      'the tasks header no longer enters the Tasks tab through the tab bar',
    );
  });

  it('lets the section title itself open the tab, not only the «все» link', () => {
    assert.ok(
      home.includes(`<Pressable onPress={openCron} hitSlop={8} testID="home-jobs-title">`),
      'the jobs title is no longer a tap target',
    );
    assert.ok(
      home.includes(`<Pressable onPress={openTasks} hitSlop={8} testID="home-tasks-title">`),
      'the tasks title is no longer a tap target',
    );
  });

  it('opens a card through Задачи → TaskDetail, carrying the board slug the read returned', () => {
    assert.ok(
      home.includes(
        `tabs.navigate('Tasks', { screen: 'TaskDetail', params: { board: widgets.board, taskId: task.id, title: task.title }`,
      ),
      'a card tap no longer opens the card detail with its board slug',
    );
    // Without a slug the list is the honest fallback — never a detail screen addressed by "".
    assert.ok(!home.includes(`board: ''`), 'the detail screen must not be opened with an empty board');
  });
});
