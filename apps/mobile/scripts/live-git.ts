/**
 * Live check for the «Изменения» screen: one real bridge server over THIS PC's real projects, and
 * the app's own client code (`GET /v1/git/status`, `GET /v1/git/diff`). No APK, no build.
 *
 * It proves the acceptance criterion end to end: an uncommitted edit inside a project folder shows
 * up on the phone (as a new file, then as its diff), and disappears when the edit is undone. The
 * edit is a throwaway file created and deleted here — nothing is staged, committed or checked out.
 * Driven by scripts/live-git.sh; unlike the smoke test it is not hermetic: it sees the real project
 * list and the real repository, which is the point.
 */
import { randomBytes } from 'node:crypto';
import { unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { BridgeClient } from '../src/bridge/client';
import { gitDiffTarget, diffLines } from '../src/git/changes';

const [baseUrl, pairId, code] = process.argv.slice(2);
if (!code) throw new Error('usage: live-git.ts <baseUrl> <pairId> <code>');

let failed = 0;
const check = (name: string, ok: boolean, detail = '') => {
  console.log(`${ok ? '✔' : '✖'} ${name}${detail ? `  — ${detail}` : ''}`);
  if (!ok) failed++;
};

async function main(): Promise<void> {
  const boot = new BridgeClient({ baseUrl: baseUrl! });
  await boot.health();

  // 1. No token -> the PC refuses: a diff is only readable from a paired phone.
  const anonymous = new BridgeClient({ baseUrl: baseUrl! });
  const rejected = await anonymous.gitStatus('hub-app').then(
    () => null,
    (err: { status?: number }) => err.status,
  );
  check('git status without a device token is refused (401)', rejected === 401, String(rejected));

  const paired = await boot.pairComplete({
    code,
    pairId: pairId!,
    deviceName: 'live-git-check',
    platform: 'android',
    appVersion: '0.0.0-live',
  });
  const client = new BridgeClient({ baseUrl: baseUrl!, token: paired.deviceToken });

  // 2. Pick a project that really is a git checkout on this PC: this repository first (that is the
  // one whose uncommitted work is being looked at), then LIVE_GIT_PROJECT, then any other.
  const repoRoot = resolve(process.cwd(), '..', '..');
  const projects = (await client.projects()).items;
  const wanted = process.env.LIVE_GIT_PROJECT;
  const candidates = projects.filter((p) => p.path);
  const order = [
    ...candidates.filter((p) => resolve(p.path!) === repoRoot),
    ...(wanted ? candidates.filter((p) => p.slug === wanted) : []),
    ...candidates.filter((p) => resolve(p.path!) !== repoRoot && p.slug !== wanted),
  ];
  let chosen: (typeof candidates)[number] | null = null;
  let status = null as Awaited<ReturnType<BridgeClient['gitStatus']>> | null;
  for (const project of order) {
    const st = await client.gitStatus(project.slug).catch(() => null);
    if (st?.repo) {
      chosen = project;
      status = st;
      break;
    }
  }
  check('some project on this PC is a git repository', chosen !== null, chosen?.slug ?? 'none');
  if (!chosen || !status) {
    console.error('\nno git-backed project to check');
    process.exit(1);
  }
  check('status carries the project folder and the branch',
    Boolean(status.project.path) && Boolean(status.branch),
    `${status.branch}@${status.head}`);

  // 3. The acceptance criterion: an uncommitted edit is visible on the phone.
  const name = `.phone-live-git-${process.pid}.md`;
  const file = join(status.project.path, name);
  writeFileSync(file, `# live probe ${randomBytes(4).toString('hex')}\n`);
  try {
    const after = await client.gitStatus(chosen.slug);
    const row = after.files.find((f) => f.path === name);
    check('a new uncommitted file shows up in git status', row != null,
      row ? `${row.status}${row.untracked ? ' untracked' : ''}` : `${after.files.length} files`);
    check('the file is reported relative to the project folder', row?.path === name, row?.path);
    check('counts follow the list', after.counts.untracked >= 1, JSON.stringify(after.counts));

    const diff = await client.gitDiff(chosen.slug, name);
    check('its diff comes back as a unified diff', diff.diff.includes(`+${'# live probe'}`),
      diff.diff.split('\n').slice(0, 3).join(' / '));
    check('the diff is not truncated for a two-line file', diff.truncated === false, `${diff.bytes} bytes`);
    const kinds = diffLines(diff.diff).map((l) => l.kind);
    check('the phone can colour the lines', kinds.includes('add') && kinds.includes('meta'),
      kinds.join(','));

    // 4. The same call is what a `git diff` tool row's «Показать» does.
    const target = gitDiffTarget(JSON.stringify({ command: `git diff -- ${name}` }));
    check('a tool row of `git diff -- <path>` maps to that diff',
      target.isDiff && target.path === name, JSON.stringify(target));
  } finally {
    try {
      unlinkSync(file);
    } catch {
      /* the probe is gone already */
    }
  }

  const restored = await client.gitStatus(chosen.slug);
  check('the probe is gone after cleanup', !restored.files.some((f) => f.path === name));

  // 5. A path outside the project folder is refused, and so is an unknown project.
  const outside = await client.gitDiff(chosen.slug, '/etc/passwd').then(
    () => null,
    (err: { status?: number }) => err.status,
  );
  check('a diff outside the project folder is refused (403)', outside === 403, String(outside));
  const unknown = await client.gitStatus('no-such-project').then(
    () => null,
    (err: { status?: number }) => err.status,
  );
  check('an unknown project is refused (404)', unknown === 404, String(unknown));

  // 6. The whole-folder diff works too (that is the screen's header button).
  const whole = await client.gitDiff(chosen.slug);
  check('the whole-folder diff answers', Array.isArray(whole.stat), `${whole.stat.length} files`);
  check('it never streams more than 200 KB', whole.diff.length <= 200 * 1024, `${whole.bytes} bytes`);

  if (failed) {
    console.error(`\n${failed} check(s) failed`);
    process.exit(1);
  }
  console.log('\nlive git OK');
}

void main().catch((err) => {
  console.error(err);
  process.exit(1);
});
