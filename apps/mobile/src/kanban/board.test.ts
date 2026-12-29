import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { KanbanTask } from '../bridge/types';
import {
  RAIL_WIDTH,
  UNASSIGNED_LANE,
  agoLabel,
  autoCollapsed,
  boardColumnNames,
  cardHints,
  cardSummary,
  columnTone,
  columnWidth,
  footerModel,
  initials,
  isCollapsed,
  isLockedTarget,
  lanePhase,
  profileColor,
  reconcileOverrides,
  runningLanes,
  shortId,
  snapOffsets,
  toggleCollapse,
} from './board';
import { COLUMN_NAMES, columnHelp, columnLabel, lockedReason, ru } from './i18n';
import { BOARD_PREFS_KEY, defaultBoardPrefs, parseBoardPrefs, serializeBoardPrefs } from './prefs';

const NOW = 1_800_000_000;

const task = (over: Partial<KanbanTask> = {}): KanbanTask => ({
  id: 't_358eb92b',
  title: 'Доска как у десктопа',
  status: 'ready',
  assignee: 'mate-dev',
  priority: 0,
  created_at: '2026-11-29T20:00:00-05:00',
  updated_at: '2026-11-29T21:00:00-05:00',
  parent_count: 0,
  child_count: 0,
  comment_count: 0,
  ...over,
});

describe('column tones (desktop COLUMN_META)', () => {
  it('uses the desktop hexes and the theme neutral for the rest', () => {
    assert.equal(columnTone('scheduled', '#999'), '#a78bfa');
    assert.equal(columnTone('ready', '#999'), '#60a5fa');
    assert.equal(columnTone('running', '#999'), '#34d399');
    assert.equal(columnTone('blocked', '#999'), '#f87171');
    assert.equal(columnTone('review', '#999'), '#fbbf24');
    for (const neutral of ['triage', 'todo', 'done', 'archived', 'brand-new']) {
      assert.equal(columnTone(neutral, '#999'), '#999', neutral);
    }
  });

  it('review / running / scheduled are never a drop target', () => {
    for (const n of ['review', 'running', 'scheduled']) assert.equal(isLockedTarget(n), true, n);
    for (const n of ['triage', 'todo', 'ready', 'blocked', 'done']) assert.equal(isLockedTarget(n), false, n);
  });
});

describe('ids and column list', () => {
  it('short id drops the t_ prefix and keeps six characters', () => {
    assert.equal(shortId('t_358eb92b'), '358eb9');
    assert.equal(shortId('abc'), 'abc');
    assert.equal(shortId(null), '');
    assert.equal(shortId(undefined), '');
  });

  it('keeps the PC order, hides the archive, falls back when the PC sent none', () => {
    assert.deepEqual(boardColumnNames(['triage', 'todo', 'running', 'archived'], ['x']), ['triage', 'todo', 'running']);
    assert.deepEqual(boardColumnNames([], ['a', 'archived', 'b']), ['a', 'b']);
    assert.deepEqual(boardColumnNames(undefined, ['a']), ['a']);
    // a column this build never heard of is kept
    assert.deepEqual(boardColumnNames(['todo', 'qa'], []), ['todo', 'qa']);
  });
});

describe('collapse — empty columns fold into rails', () => {
  it('folds only a board that has work, so a fresh board shows its whole shape', () => {
    assert.equal(autoCollapsed(0, true), true);
    assert.equal(autoCollapsed(0, false), false);
    assert.equal(autoCollapsed(3, true), false);
  });

  it('an override wins over the automatic rule', () => {
    assert.equal(isCollapsed('todo', 0, true, {}), true);
    assert.equal(isCollapsed('todo', 0, true, { todo: false }), false);
    assert.equal(isCollapsed('todo', 4, true, { todo: true }), true);
  });

  it('toggling flips the state and drops an override that equals the automatic one', () => {
    // empty column on a busy board: auto = folded → tap expands (override false), tap again = auto → no override
    const opened = toggleCollapse({}, 'todo', 0, true);
    assert.deepEqual(opened, { todo: false });
    assert.deepEqual(toggleCollapse(opened, 'todo', 0, true), {});
    // full column: auto = open → tap folds (override true)
    assert.deepEqual(toggleCollapse({}, 'running', 2, true), { running: true });
    assert.deepEqual(toggleCollapse({ running: true }, 'running', 2, true), {});
  });

  it('does not mutate what it was given', () => {
    const before = { todo: false };
    toggleCollapse(before, 'todo', 0, true);
    assert.deepEqual(before, { todo: false });
  });

  it('a fold lives only for the column’s current empty/full phase', () => {
    const cols = (a: number, b: number) => lanePhase([{ name: 'todo', count: a }, { name: 'done', count: b }]);
    assert.equal(cols(0, 3), 'todo:empty|done:full');
    const overrides = { todo: false, done: true };
    // first sight: nothing to compare with
    assert.equal(reconcileOverrides(null, cols(0, 3), overrides), overrides);
    // unchanged phase: same object back
    assert.equal(reconcileOverrides(cols(0, 3), cols(0, 3), overrides), overrides);
    // todo gets its first card: its override goes, the other stays
    const next = reconcileOverrides(cols(0, 3), cols(1, 3), overrides);
    assert.deepEqual(next, { done: true });
    assert.deepEqual(overrides, { todo: false, done: true }, 'input untouched');
    // a column with no override is simply unaffected
    const untouched = { todo: true };
    assert.equal(reconcileOverrides(cols(1, 3), cols(1, 0), untouched), untouched);
  });
});

describe('column strip geometry', () => {
  it('a column is ~85 % of the screen, clamped', () => {
    assert.equal(columnWidth(400), 340);
    assert.equal(columnWidth(200), 240);
    assert.equal(columnWidth(1200), 360);
  });

  it('snap offsets account for narrow rails', () => {
    assert.deepEqual(snapOffsets([false, true, true, false], 300, 8), [0, 308, 308 + RAIL_WIDTH + 8, 308 + 2 * (RAIL_WIDTH + 8)]);
    assert.deepEqual(snapOffsets([], 300), []);
  });
});

describe('lanes by profile', () => {
  const running = [
    task({ id: 't_1', status: 'running', assignee: 'mate-dev' }),
    task({ id: 't_2', status: 'running', assignee: 'mate-reviewer' }),
    task({ id: 't_3', status: 'running', assignee: 'mate-dev' }),
    task({ id: 't_4', status: 'running', assignee: null }),
  ];

  it('groups Running by assignee, sorted, unassigned under its own key', () => {
    const lanes = runningLanes('running', running, true)!;
    assert.deepEqual(lanes.map(([name]) => name), ['mate-dev', 'mate-reviewer', UNASSIGNED_LANE]);
    assert.deepEqual(lanes[0][1].map((t) => t.id), ['t_1', 't_3'], 'card order inside a lane is kept');
  });

  it('is flat when off, for other columns, or when empty', () => {
    assert.equal(runningLanes('running', running, false), null);
    assert.equal(runningLanes('ready', running, true), null);
    assert.equal(runningLanes('running', [], true), null);
  });
});

describe('profile identity', () => {
  it('has the desktop’s hue for a name (same string hash)', () => {
    // values from the desktop's lib/profile-color.ts hashString(name) % 360
    assert.equal(profileColor('mate-dev')!.hue, 293);
    assert.equal(profileColor('mate-reviewer')!.hue, 29);
    assert.equal(profileColor('planner')!.hue, 114);
  });

  it('turns that hue into hsl(h 68% 58%) as #rrggbb with a 22 % tint', () => {
    for (const name of ['mate-dev', 'mate-reviewer', 'planner']) {
      const c = profileColor(name)!;
      assert.match(c.fg, /^#[0-9a-f]{6}$/);
      const [r, g, b] = [1, 3, 5].map((i) => parseInt(c.fg.slice(i, i + 2), 16) / 255);
      const max = Math.max(r, g, b);
      const min = Math.min(r, g, b);
      const l = (max + min) / 2;
      const s = (max - min) / (1 - Math.abs(2 * l - 1));
      let hue = 0;
      const d = max - min;
      if (max === r) hue = ((g - b) / d) % 6;
      else if (max === g) hue = (b - r) / d + 2;
      else hue = (r - g) / d + 4;
      hue = (hue * 60 + 360) % 360;
      assert.ok(Math.abs(hue - c.hue) <= 1, `${name}: hue ${hue} vs ${c.hue}`);
      assert.ok(Math.abs(s - 0.68) < 0.02, `${name}: saturation ${s}`);
      assert.ok(Math.abs(l - 0.58) < 0.01, `${name}: lightness ${l}`);
      assert.match(c.soft, /^rgba\(\d+, \d+, \d+, 0\.22\)$/);
    }
  });

  it('default / empty profiles have no colour', () => {
    for (const n of ['default', '', '  ', null, undefined]) assert.equal(profileColor(n as string | null | undefined), null, String(n));
  });

  it('is stable', () => {
    assert.deepEqual(profileColor('mate-dev'), profileColor(' mate-dev '));
  });

  it('initials: two words max, upper-cased', () => {
    assert.equal(initials('mate-dev'), 'MD');
    assert.equal(initials('planner'), 'P');
    assert.equal(initials('a_b_c'), 'AB');
    assert.equal(initials('  '), '?');
  });
});

describe('card text', () => {
  it('prefers the newest worker summary over the body, one flat paragraph', () => {
    assert.equal(cardSummary({ latest_summary: 'Сделано\nвсё', body: 'старое' }), 'Сделано всё');
    assert.equal(cardSummary({ latest_summary: null, body: '## Заголовок\n\n  текст ' }), '## Заголовок текст');
    assert.equal(cardSummary({ latest_summary: null, body: null }), '');
    assert.equal(cardSummary({}), '');
  });

  it('ages are compact', () => {
    assert.equal(agoLabel(NOW - 20, NOW), 'now');
    assert.equal(agoLabel(NOW - 5 * 60, NOW), '5m');
    assert.equal(agoLabel(NOW - 3 * 3600, NOW), '3h');
    assert.equal(agoLabel(NOW - 4 * 86400, NOW), '4d');
    assert.equal(agoLabel(null, NOW), null);
  });
});

describe('card footer — what the desktop CardFooter shows', () => {
  const ctx = { nowSec: NOW };

  it('running: avatar + ticking clock, no queued chip', () => {
    const f = footerModel(task({ status: 'running', current_run_started_at: NOW - 34, last_heartbeat_at: NOW - 5 }), ctx);
    assert.equal(f.arc, 'running');
    assert.equal(f.clock, true);
    assert.equal(f.noHeartbeat, false);
    assert.equal(f.avatar, 'mate-dev');
    assert.equal(f.attached, null);
  });

  it('running without a heartbeat: «нет heartbeat», clock off', () => {
    const f = footerModel(task({ status: 'running', last_heartbeat_at: NOW - 300 }), ctx);
    assert.equal(f.arc, 'stale');
    assert.equal(f.noHeartbeat, true);
    assert.equal(f.clock, false);
  });

  it('queued (ready/review/triage with an owner): a named chip instead of the avatar', () => {
    const ready = footerModel(task({ status: 'ready' }), ctx);
    assert.equal(ready.attached, 'mate-dev');
    assert.equal(ready.attachedInferred, false);
    assert.equal(ready.avatar, null);
    assert.equal(ready.clock, false);
    const review = footerModel(task({ status: 'review', assignee: 'mate-reviewer' }), ctx);
    assert.equal(review.attached, 'mate-reviewer');
  });

  it('ready without an assignee: «не запустится» — unless a default assignee exists, then the chip is inferred', () => {
    const bare = footerModel(task({ status: 'ready', assignee: null }), ctx);
    assert.equal(bare.wontRun, true);
    assert.equal(bare.attached, null);
    const withDefault = footerModel(task({ status: 'ready', assignee: null }), { ...ctx, fallbackAssignee: 'default' });
    assert.equal(withDefault.wontRun, false);
    assert.equal(withDefault.attached, 'default');
    assert.equal(withDefault.attachedInferred, true);
  });

  it('triage with a known orchestrator shows who specs it', () => {
    const f = footerModel(task({ status: 'triage', assignee: null }), { ...ctx, orchestrator: 'planner' });
    assert.equal(f.attached, 'planner');
    assert.equal(f.attachedInferred, true);
    assert.equal(footerModel(task({ status: 'triage', assignee: null }), ctx).attached, null);
  });

  it('block_kind only while the card is blocked (it survives an unblock in the DB)', () => {
    assert.equal(footerModel(task({ status: 'blocked', block_kind: 'needs_input' }), ctx).blockKind, 'needs_input');
    assert.equal(footerModel(task({ status: 'ready', block_kind: 'needs_input' }), ctx).blockKind, null);
    assert.equal(footerModel(task({ status: 'blocked', block_kind: null }), ctx).blockKind, null);
  });

  it('counters: priority only when raised, progress only with children, links sum parents + children', () => {
    const f = footerModel(
      task({
        priority: 75,
        progress: { done: 2, total: 5 },
        comment_count: 3,
        link_counts: { parents: 1, children: 4 },
        warnings: { count: 2, kinds: {}, latest_at: NOW, highest_severity: 'warning' },
      }),
      ctx,
    );
    assert.equal(f.priority, 75);
    assert.deepEqual(f.progress, { done: 2, total: 5 });
    assert.equal(f.comments, 3);
    assert.equal(f.links, 5);
    assert.equal(f.warnings, 2);
    const quiet = footerModel(task({ priority: 0, progress: { done: 0, total: 0 }, link_counts: { parents: 0, children: 0 }, warnings: null }), ctx);
    assert.equal(quiet.priority, null);
    assert.equal(quiet.progress, null);
    assert.equal(quiet.comments, 0);
    assert.equal(quiet.links, 0);
    assert.equal(quiet.warnings, 0);
  });

  it('age shows only on an unowned card that is not «won’t run»', () => {
    const base = { created_at_ts: NOW - 7200 };
    assert.equal(footerModel(task({ ...base, status: 'todo', assignee: null }), ctx).created, '2h');
    assert.equal(footerModel(task({ ...base, status: 'todo', assignee: 'mate-dev' }), ctx).created, null);
    assert.equal(footerModel(task({ ...base, status: 'ready', assignee: null }), ctx).created, null);
  });

  it('short id is always there', () => {
    assert.equal(footerModel(task(), ctx).shortId, '358eb9');
  });

  it('an old bridge (no desktop fields) still renders a footer', () => {
    const f = footerModel(task({ status: 'running' }), ctx);
    assert.equal(f.arc, 'running');
    assert.equal(f.clock, true, 'clock is the run-clock component’s job to hide when there is no start');
    assert.equal(f.progress, null);
    assert.equal(f.warnings, 0);
  });
});

describe('long-press hints (the desktop tooltips)', () => {
  const ctx = { nowSec: NOW };
  const hints = (t: KanbanTask, c = ctx) => cardHints(t, footerModel(t, c), ru);

  it('explains the arc, the chip, the block kind and «не запустится»', () => {
    assert.deepEqual(hints(task({ status: 'running' })), [ru.arcRunning]);
    assert.deepEqual(hints(task({ status: 'running', last_heartbeat_at: NOW - 999 })), [ru.arcStale]);
    assert.deepEqual(hints(task({ status: 'ready' })), [ru.attachedTip('mate-dev')]);
    assert.deepEqual(hints(task({ status: 'review' })), [ru.reviewChecking]);
    assert.deepEqual(hints(task({ status: 'blocked', block_kind: 'transient' })), [ru.blockKindTip('transient')]);
    assert.deepEqual(hints(task({ status: 'ready', assignee: null })), [ru.wontRunTip]);
    assert.deepEqual(hints(task({ status: 'triage', assignee: null }), { nowSec: NOW, orchestrator: 'planner' } as never), [ru.orchestratorTip('planner')]);
  });

  it('nothing to say about a plain card', () => {
    assert.deepEqual(hints(task({ status: 'done' })), []);
    assert.deepEqual(hints(task({ status: 'todo' })), []);
  });
});

describe('ru texts', () => {
  it('every column the desktop knows has a label and a help line', () => {
    for (const name of COLUMN_NAMES) {
      assert.ok(columnLabel(name) && columnLabel(name) !== name, `label ${name}`);
      assert.ok(columnHelp(name).length > 10, `help ${name}`);
    }
  });

  it('labels are distinct (two columns must not read the same)', () => {
    const labels = COLUMN_NAMES.map((n) => columnLabel(n));
    assert.equal(new Set(labels).size, labels.length);
  });

  it('a column this build has never heard of keeps the dispatcher’s own word', () => {
    assert.equal(columnLabel('qa'), 'qa');
    assert.equal(columnHelp('qa'), '');
  });

  it('every locked column has a reason, and they are exactly the locked ones', () => {
    for (const n of ['review', 'running', 'scheduled']) assert.ok(lockedReason(n).length > 10, n);
    assert.equal(lockedReason('todo'), '');
    assert.deepEqual(Object.keys(ru.locked).sort(), ['review', 'running', 'scheduled']);
  });

  it('block kind tips cover every kind plus the dependency default', () => {
    const tips = ['needs_input', 'capability', 'transient', 'dependency', 'something-new'].map(ru.blockKindTip);
    assert.equal(new Set(tips).size, 4, 'four distinct sentences; an unknown kind reads as a dependency');
    assert.equal(ru.blockKindTip('something-new'), ru.blockKindTip('dependency'));
  });

  it('is Russian where it speaks to the user', () => {
    for (const text of [ru.working, ru.noHeartbeat, ru.wontRun, ru.empty, ru.title]) assert.match(text, /[А-Яа-я]/, text);
  });

  it('keeps the strings the spec names', () => {
    assert.equal(ru.working, 'работает');
    assert.equal(ru.noHeartbeat, 'нет heartbeat');
    assert.equal(ru.wontRun, 'не запустится');
  });
});

describe('board prefs', () => {
  it('defaults: lanes by profile on, nothing folded', () => {
    assert.deepEqual(defaultBoardPrefs(), { lanesByProfile: true, collapsed: {} });
    assert.deepEqual(parseBoardPrefs(null), defaultBoardPrefs());
    assert.deepEqual(parseBoardPrefs(''), defaultBoardPrefs());
  });

  it('round-trips', () => {
    const prefs = { lanesByProfile: false, collapsed: { todo: false, done: true } };
    assert.deepEqual(parseBoardPrefs(serializeBoardPrefs(prefs)), prefs);
  });

  it('survives garbage without throwing', () => {
    for (const raw of ['{', 'null', '[]', '42', '"x"', '{"lanesByProfile":"yes","collapsed":[1]}']) {
      assert.doesNotThrow(() => parseBoardPrefs(raw), raw);
      assert.deepEqual(parseBoardPrefs(raw), defaultBoardPrefs(), raw);
    }
  });

  it('keeps only boolean overrides', () => {
    assert.deepEqual(parseBoardPrefs('{"collapsed":{"a":true,"b":"x","c":1,"d":false}}').collapsed, { a: true, d: false });
  });

  it('has its own storage key', () => {
    assert.equal(BOARD_PREFS_KEY, 'kanban.board.view');
  });
});
