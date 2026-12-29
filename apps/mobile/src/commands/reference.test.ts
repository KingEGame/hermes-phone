import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  commandInsertText,
  countLabel,
  filterCommands,
  groupCommands,
  normalizeQuery,
  searchCommands,
  subcommandInsertText,
} from './reference';
import { cachedCommands, forgetCommands, rememberCommands } from './cache';
import type { SlashCommand } from '../bridge/types';

const cmd = (over: Partial<SlashCommand> & { name: string }): SlashCommand => ({
  description: over.description ?? `${over.name} does things`,
  argsHint: '',
  category: 'Session',
  subcommands: [],
  argumentMode: null,
  aliases: [],
  destructive: false,
  ...over,
});

const COMMANDS: SlashCommand[] = [
  cmd({ name: 'new', description: 'Start a new session', aliases: ['reset'], destructive: true }),
  cmd({ name: 'worktree', description: 'Git worktrees', subcommands: ['new', 'list', 'prune'] }),
  cmd({ name: 'model', description: 'Switch model', argsHint: '[model] [--provider name]', category: 'Configuration' }),
  cmd({ name: 'effort', description: 'Adjust the model effort', category: 'Configuration' }),
  cmd({ name: 'help', description: 'Show available commands', argsHint: '[skills|<filter>]', category: 'Info' }),
  cmd({ name: 'profile', description: 'Switch the Hermes profile', aliases: ['prof'], category: '' }),
];

describe('commands reference', () => {
  it('copies the command name and a trailing space, never the placeholder arguments', () => {
    assert.equal(commandInsertText(COMMANDS[2]!), '/model ');
    assert.equal(commandInsertText(COMMANDS[4]!), '/help ');
    assert.equal(commandInsertText(COMMANDS[0]!), '/new ');
    assert.equal(subcommandInsertText(COMMANDS[1]!, 'list'), '/worktree list ');
  });

  it('normalises the query, including a typed slash', () => {
    assert.equal(normalizeQuery('  /Mod '), 'mod');
    assert.equal(normalizeQuery(''), '');
  });

  it('searches name, aliases and description', () => {
    assert.deepEqual(filterCommands(COMMANDS, 'work').map((c) => c.name), ['worktree']);
    assert.deepEqual(filterCommands(COMMANDS, 'reset').map((c) => c.name), ['new']);
    assert.deepEqual(filterCommands(COMMANDS, 'prof').map((c) => c.name), ['profile']);
    // description-only hit: «Git» is in no name here
    assert.deepEqual(filterCommands(COMMANDS, 'git').map((c) => c.name), ['worktree']);
    assert.deepEqual(filterCommands(COMMANDS, 'zzz'), []);
  });

  it('puts name/alias hits before description-only hits', () => {
    // «model» is a name, and also a word in the effort row's description.
    assert.deepEqual(filterCommands(COMMANDS, 'model').map((c) => c.name), ['model', 'effort']);
  });

  it('sorts alphabetically when nothing starts with the query', () => {
    assert.deepEqual(filterCommands(COMMANDS, 'f').map((c) => c.name), ['effort', 'profile']);
  });

  it('keeps registry order when the query is empty', () => {
    assert.deepEqual(filterCommands(COMMANDS, '   ').map((c) => c.name), [
      'new',
      'worktree',
      'model',
      'effort',
      'help',
      'profile',
    ]);
  });

  it('groups by category in first-seen order and names the uncategorised bucket', () => {
    const groups = groupCommands(COMMANDS);
    assert.deepEqual(groups.map((g) => g.category), ['Session', 'Configuration', 'Info', 'Other']);
    assert.deepEqual(groups[0]!.commands.map((c) => c.name), ['new', 'worktree']);
    assert.deepEqual(groups[3]!.commands.map((c) => c.name), ['profile']);
  });

  it('search returns groups of surviving rows only', () => {
    const groups = searchCommands(COMMANDS, 'model');
    assert.deepEqual(groups.map((g) => g.category), ['Configuration']);
    assert.deepEqual(groups[0]!.commands.map((c) => c.name), ['model', 'effort']);
    assert.deepEqual(searchCommands(COMMANDS, 'zzz'), []);
  });

  it('keeps the destructive flag through search and grouping, so the row can mark it', () => {
    assert.equal(filterCommands(COMMANDS, 'reset')[0]?.destructive, true);
    assert.equal(searchCommands(COMMANDS, 'reset')[0]?.commands[0]?.destructive, true);
    // grouped with the empty query too: the flag is a property of the row, not of the hit
    assert.equal(groupCommands(COMMANDS)[0]!.commands[0]!.destructive, true);
    assert.equal(filterCommands(COMMANDS, 'help')[0]?.destructive, false);
  });

  it('an empty registry is a valid answer: no groups, no rows, no crash', () => {
    assert.deepEqual(groupCommands([]), []);
    assert.deepEqual(filterCommands([], ''), []);
    assert.deepEqual(filterCommands([], 'anything'), []);
    assert.deepEqual(searchCommands([], ''), []);
    assert.deepEqual(searchCommands([], 'anything'), []);
    assert.equal(countLabel(0, 0), '0');
  });

  it('counts what is shown', () => {
    assert.equal(countLabel(5, 5), '5');
    assert.equal(countLabel(103, 4), '4 of 103');
  });

  it('keeps the last registry answer for the session, so an offline open is not an empty screen', () => {
    assert.equal(cachedCommands(), null);
    const saved = rememberCommands(COMMANDS, 1_700_000_000_000);
    assert.deepEqual(saved, { items: COMMANDS, at: 1_700_000_000_000 });
    assert.deepEqual(cachedCommands()?.items.map((c) => c.name), COMMANDS.map((c) => c.name));
    forgetCommands();
    assert.equal(cachedCommands(), null);
  });
});

// ── entry points: the screen must be reachable from the chat and from Settings ───────────────────
const HERE = dirname(fileURLToPath(import.meta.url));
const read = (rel: string) => readFileSync(join(HERE, rel), 'utf8');

describe('command reference entry points', () => {
  it('registers the screen in the Settings stack, where both entry points lead', () => {
    const nav = read('../navigation/RootNavigator.tsx');
    const start = nav.indexOf('function SettingsStack()');
    assert.ok(start > 0, 'SettingsStack is in RootNavigator.tsx');
    const body = nav.slice(start, nav.indexOf('\nfunction ', start + 10));
    assert.ok(body.includes('<Stack.Screen name="Commands" component={CommandsReferenceScreen}'), body);
  });

  it('opens from a chat header through the tab bar — a bare navigate would stop at the tab bar', () => {
    const chat = read('../screens/ChatScreen.tsx');
    assert.ok(chat.includes('HelpCircle'), 'the header icon is imported');
    assert.ok(chat.includes('testID="chat-commands"'), 'the icon is addressable in a UI check');
    assert.ok(
      chat.includes(`tabBarOf(navigation)?.navigate('Settings', { screen: 'Commands' })`),
      'the chat header names the Settings tab and the screen inside it',
    );
    assert.equal(
      /navigation\.navigate\('Commands'/.test(chat),
      false,
      'a bare navigate("Commands") from the Sessions stack is swallowed by the tab bar',
    );
  });

  it('opens from Settings as a plain push, since the screen is in that stack', () => {
    const settings = read('../screens/SettingsScreen.tsx');
    assert.ok(settings.includes(`navigation.navigate('Commands')`), 'the card pushes the Commands screen');
    assert.ok(settings.includes('testID="open-commands"'), 'the card is addressable in a UI check');
  });
});

describe('command reference rendering', () => {
  const list = read('../components/CommandList.tsx');

  it('marks a destructive row with a badge, and only that row', () => {
    assert.ok(
      /command\.destructive \? \(/.test(list),
      'the badge is gated on the registry flag — a plain command gets no warning',
    );
    assert.ok(
      /<AlertTriangle size=\{\d+\} color=\{colors\.dangerText\}/.test(list),
      'the glyph is rendered inside the destructive badge, not just imported',
    );
    assert.ok(list.includes('destructive'), 'the badge names the risk');
  });

  it('shows an empty registry as an explained state, not a blank list', () => {
    const screen = read('../screens/CommandsReferenceScreen.tsx');
    assert.ok(screen.includes('ListEmptyComponent'), 'the section list has an empty state');
    assert.ok(screen.includes('testID="commands-empty"'), 'the empty state is addressable');
    assert.ok(
      screen.includes('ПК вернул пустой реестр команд'),
      'an empty registry gets its own explanation, distinct from a failed request',
    );
  });
});

describe('command reference offline behaviour', () => {
  const screen = read('../screens/CommandsReferenceScreen.tsx');

  it('starts from the session cache and seeds it from every answer', () => {
    assert.ok(screen.includes('cachedCommands()'), 'the screen reads the cache');
    assert.ok(screen.includes('rememberCommands(items)'), 'a fresh answer refreshes the cache');
  });

  it('falls back to the cached list and says why, instead of an empty screen', () => {
    assert.ok(screen.includes('catch'), 'a failed request is handled');
    assert.ok(screen.includes('cached.items'), 'the cached rows are shown');
    assert.ok(screen.includes('ПК недоступен — список из кэша'), 'the banner names the fallback');
    assert.ok(screen.includes("testID={stale ? 'commands-offline' : 'commands-error'}"), 'the banner distinguishes cache from a cold failure');
  });
});
