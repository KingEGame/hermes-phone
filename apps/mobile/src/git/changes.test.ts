import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  barCounts,
  branchLine,
  changeHint,
  changesSummary,
  diffLines,
  gitDiffTarget,
  statSummary,
  statusTone,
} from './changes';
import type { GitFileChange, GitStatus } from '../bridge/types';

const file = (over: Partial<GitFileChange> = {}): GitFileChange => ({
  path: 'src/a.ts',
  status: 'M',
  staged: false,
  untracked: false,
  old: null,
  ...over,
});

const status = (over: Partial<GitStatus> = {}): GitStatus => ({
  project: { slug: 'demo', name: 'Demo', path: '/p/demo' },
  repo: true,
  branch: 'hermes-phone-bridge',
  head: '8c2e77d',
  ahead: null,
  behind: null,
  files: [],
  counts: { modified: 0, added: 0, deleted: 0, renamed: 0, untracked: 0 },
  clean: true,
  truncated: false,
  ...over,
});

describe('file letters', () => {
  it('maps the git letter to the colour the chip uses', () => {
    assert.equal(statusTone('M'), 'modified');
    assert.equal(statusTone('A'), 'added');
    assert.equal(statusTone('D'), 'deleted');
    assert.equal(statusTone('R'), 'renamed');
    assert.equal(statusTone('C'), 'renamed');
    assert.equal(statusTone('U'), 'conflict');
  });

  it('explains a row in one line', () => {
    assert.equal(changeHint(file({ status: 'R', old: 'src/old.ts' })), 'from src/old.ts');
    assert.equal(changeHint(file({ status: 'A', untracked: true })), 'new file, not added');
    assert.equal(changeHint(file({ staged: true })), 'staged');
    assert.equal(changeHint(file()), '');
  });
});

describe('header lines', () => {
  it('summarises the change counts', () => {
    const st = status({ counts: { modified: 3, added: 1, deleted: 2, renamed: 0, untracked: 2 } });
    assert.equal(changesSummary(st), '3 modified · 1 added · 2 deleted · 2 new');
    assert.equal(changesSummary(status()), 'No changes');
  });

  it('names the branch, head and its distance from the upstream', () => {
    assert.equal(branchLine(status()), 'hermes-phone-bridge · 8c2e77d');
    assert.equal(branchLine(status({ ahead: 1, behind: 2 })), 'hermes-phone-bridge · 8c2e77d · ↑1 ↓2');
    assert.equal(branchLine(status({ branch: null, head: null })), 'detached · no commits');
    assert.equal(branchLine(status({ repo: false })), 'Not a git repository');
  });
});

describe('unified diff rendering', () => {
  const body = [
    'diff --git a/src/a.ts b/src/a.ts',
    'index 4cb29ea..6addb9b 100644',
    '--- a/src/a.ts',
    '+++ b/src/a.ts',
    '@@ -1,3 +1,4 @@',
    ' one',
    '-two',
    '+TWO',
    ' three',
    '+four',
    '',
  ].join('\n');

  it('classifies every line', () => {
    const rows = diffLines(body);
    assert.deepEqual(rows.map((r) => r.kind), [
      'meta', 'meta', 'meta', 'meta', 'hunk', 'context', 'del', 'add', 'context', 'add',
    ]);
  });

  it('keeps the leading +/- in the text so columns line up', () => {
    const rows = diffLines(body);
    assert.equal(rows[6]!.text, '-two');
    assert.equal(rows[7]!.text, '+TWO');
  });

  it('a "+++"/"---" header line is metadata, not content', () => {
    const rows = diffLines('--- a\n+++ b\n');
    assert.deepEqual(rows.map((r) => r.kind), ['meta', 'meta']);
  });

  it('tolerates empty bodies and CRLF', () => {
    assert.deepEqual(diffLines(''), []);
    assert.deepEqual(diffLines(null), []);
    assert.deepEqual(diffLines(undefined), []);
    assert.deepEqual(diffLines('+a\r\n-b\r\n').map((r) => [r.kind, r.text]), [['add', '+a'], ['del', '-b']]);
  });

  it('one trailing newline does not become an empty row', () => {
    assert.equal(diffLines('+a\n').length, 1);
    assert.equal(diffLines('+a\n\n').length, 2);
  });
});

describe('the +/− header of a diff', () => {
  it('counts the shape git drew', () => {
    assert.deepEqual(barCounts('+++++++++++----'), { added: 11, deleted: 4 });
    assert.deepEqual(barCounts(''), { added: 0, deleted: 0 });
  });

  it('summarises files and marks', () => {
    const diff = {
      project: { slug: 'd', name: 'D', path: '/p' },
      path: null,
      stat: [
        { path: 'a', changes: 3, bar: '++-', binary: false },
        { path: 'b', changes: 2, bar: '+-', binary: false },
      ],
      diff: '',
      truncated: false,
      bytes: 10,
    };
    assert.equal(statSummary(diff), '2 files · +3 −2');
    assert.equal(statSummary({ ...diff, stat: [diff.stat[0]!] }), '1 file · +2 −1');
    assert.equal(statSummary(null), '');
  });
});

describe('tool rows that ran git diff', () => {
  it('finds a plain git diff command', () => {
    assert.deepEqual(gitDiffTarget(JSON.stringify({ command: 'git diff' })), { isDiff: true, path: null });
  });

  it('reads the path after --', () => {
    assert.deepEqual(
      gitDiffTarget(JSON.stringify({ command: 'git diff -- src/bridge/client.ts' })),
      { isDiff: true, path: 'src/bridge/client.ts' },
    );
  });

  it('allows global flags and quoted paths', () => {
    assert.deepEqual(
      gitDiffTarget(JSON.stringify({ command: "git -C /p/demo --no-pager diff 'app.tsx'" })),
      { isDiff: true, path: 'app.tsx' },
    );
  });

  it('ignores a revision like HEAD as the path', () => {
    assert.deepEqual(gitDiffTarget(JSON.stringify({ command: 'git diff HEAD' })), { isDiff: true, path: null });
    assert.deepEqual(gitDiffTarget(JSON.stringify({ command: 'git diff HEAD --stat' })), { isDiff: true, path: null });
  });

  it('a chained status+diff command still counts', () => {
    const cmd = 'cd /p/demo && git status -s && git diff --stat';
    assert.deepEqual(gitDiffTarget(JSON.stringify({ command: cmd })), { isDiff: true, path: null });
  });

  it('nested input objects and array argv are read too', () => {
    assert.equal(gitDiffTarget(JSON.stringify({ input: { command: 'git diff' } })).isDiff, true);
    assert.deepEqual(
      gitDiffTarget(JSON.stringify({ argv: ['git', 'diff', '--', 'a.py'] })),
      { isDiff: true, path: 'a.py' },
    );
  });

  it('returns nothing for other commands, prose, or git status', () => {
    assert.equal(gitDiffTarget(JSON.stringify({ command: 'ls -la' })).isDiff, false);
    assert.equal(gitDiffTarget(JSON.stringify({ command: 'git status' })).isDiff, false);
    assert.equal(gitDiffTarget('I ran git diff earlier and it was clean').isDiff, false);
    assert.equal(gitDiffTarget(JSON.stringify({ path: '/p/a.ts' })).isDiff, false);
    assert.equal(gitDiffTarget(null).isDiff, false);
    assert.equal(gitDiffTarget('').isDiff, false);
    assert.equal(gitDiffTarget('   ').isDiff, false);
  });

  it('survives arguments clipped before the closing quote', () => {
    const clipped = '{"command": "git diff -- apps/mobile/src/screen';
    assert.deepEqual(gitDiffTarget(clipped), { isDiff: true, path: 'apps/mobile/src/screen' });
  });
});
