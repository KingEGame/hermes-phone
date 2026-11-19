import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { matchCommands, parseDraft } from './slash';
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
  cmd({ name: 'model', description: 'Switch the model', argsHint: '[name]' }),
  cmd({ name: 'memory', description: 'Inspect memory' }),
  cmd({ name: 'new', description: 'Start a new session', aliases: ['reset'], destructive: true }),
  cmd({ name: 'help', description: 'List commands' }),
  cmd({ name: 'worktree', description: 'Git worktrees', subcommands: ['new', 'list', 'prune'] }),
];

describe('slash palette', () => {
  it('only reads slash drafts', () => {
    assert.equal(parseDraft('hello'), null);
    assert.equal(parseDraft('/a\nb'), null);
    assert.deepEqual(parseDraft('/mod'), { token: 'mod', name: 'mod', inArgs: false, argToken: '' });
    assert.deepEqual(parseDraft('/model '), { token: 'model ', name: 'model', inArgs: true, argToken: '' });
    assert.deepEqual(parseDraft('/model gpt-6'), { token: 'model gpt-6', name: 'model', inArgs: true, argToken: 'gpt-6' });
  });

  it('prefix matches come first and aliases work', () => {
    const rows = matchCommands(COMMANDS, parseDraft('/m'));
    assert.deepEqual(rows.map((r) => r.command.name), ['memory', 'model']);
    assert.equal(rows[0]!.insert, '/memory ');

    const byAlias = matchCommands(COMMANDS, parseDraft('/reset'));
    assert.deepEqual(byAlias.map((r) => r.command.name), ['new']);
  });

  it('bare slash lists everything, capped', () => {
    assert.equal(matchCommands(COMMANDS, parseDraft('/')).length, COMMANDS.length);
    assert.equal(matchCommands(COMMANDS, parseDraft('/'), 2).length, 2);
  });

  it('completes subcommands after a space', () => {
    const rows = matchCommands(COMMANDS, parseDraft('/worktree '));
    assert.deepEqual(rows.map((r) => r.sub), ['new', 'list', 'prune']);
    assert.equal(rows[0]!.insert, '/worktree new ');
    assert.deepEqual(matchCommands(COMMANDS, parseDraft('/worktree pr')).map((r) => r.sub), ['prune']);
  });

  it('offers nothing for an unknown command argument', () => {
    assert.deepEqual(matchCommands(COMMANDS, parseDraft('/nope ')), []);
    assert.deepEqual(matchCommands(COMMANDS, parseDraft('/help ')), []);
  });
});
