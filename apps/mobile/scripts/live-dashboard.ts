/**
 * Live check for the two PC widgets on Home, no APK needed: one real bridge server and the app's
 * own client, then exactly the selectors HomeScreen feeds (`upcomingJobs`, `activeCards`,
 * `whenLabel`) — plus the `TaskDetail` read the tap on a row actually performs.
 *
 * Proves with live data what the unit tests prove on fixtures: only enabled jobs with a next run
 * make the «Ближайшие задания» list, a paused job never does, only running/review cards make
 * «Активные задачи», the caps hold at three, an empty answer renders as no section at all, and a
 * board slug comes back with the cards so the tap has a detail screen to open.
 * Driven by scripts/live-dashboard.sh.
 */
import { BridgeClient } from '../src/bridge/client';
import { activeCards, dueSections, upcomingJobs, whenLabel } from '../src/chat/home';

const [baseUrl, pairId, code] = process.argv.slice(2);
if (!code) throw new Error('usage: live-dashboard.ts <baseUrl> <pairId> <code>');

let failed = 0;
const check = (name: string, ok: boolean | null, detail = '') => {
  console.log(`${ok ? '✔' : '✖'} ${name}${detail ? `  — ${detail}` : ''}`);
  if (!ok) failed++;
};

async function main(): Promise<void> {
  // Pair exactly like the app does; the widgets use this authenticated client, nothing else.
  const boot = new BridgeClient({ baseUrl: baseUrl! });
  await boot.health();
  const paired = await boot.pairComplete({
    code,
    pairId: pairId!,
    deviceName: 'live-dashboard-check',
    platform: 'android',
    appVersion: '0.0.0-live',
  });
  const client = new BridgeClient({ baseUrl: baseUrl!, token: paired.deviceToken });
  const now = Date.now();

  // 1. «Ближайшие задания» — GET /v1/cron, trimmed by the same selector Home renders.
  const cron = await client.cron();
  check('GET /v1/cron answers over the paired client', Array.isArray(cron.items), `${cron.items.length} job(s)`);
  const jobs = upcomingJobs(cron.items, now, 3);
  check(
    'only enabled jobs with a next run make the list',
    jobs.every((j) => j.enabled && !j.paused_at && Boolean(j.next_run_at)),
    jobs.map((j) => j.name).join(' | ') || 'none',
  );
  check(
    'a paused job never appears',
    !jobs.some((j) => j.id === 'e2e-paused'),
    cron.items
      .filter((j) => !j.enabled)
      .map((j) => j.id)
      .join(', ') || 'no disabled fixture',
  );
  check('the list is capped at three', jobs.length <= 3, `${jobs.length} row(s)`);
  const runs = jobs.map((j) => Date.parse(j.next_run_at!));
  check(
    'rows are ordered by the PC’s own next_run_at',
    runs.every((t, i) => i === 0 || runs[i - 1]! <= t),
    jobs.map((j) => j.next_run_at).join(' | '),
  );
  const when = jobs.map((j) => whenLabel(j.next_run_at, now));
  check(
    'each row has a distance («через …» / «сейчас»), never a negative count',
    when.every((w) => w === null || w === 'сейчас' || w.startsWith('через ')),
    jobs.map((j, i) => `${j.schedule_display} · ${when[i] ?? '—'}`).join(' | '),
  );

  // 2. «Активные задачи» — GET /v1/kanban, running/review only, priority first.
  const page = await client.kanban();
  check('GET /v1/kanban answers with a board slug', Boolean(page.board), page.board ?? 'none');
  const cards = activeCards(page.items, 3);
  check(
    'only running/review cards make the list',
    cards.every((t) => t.status === 'running' || t.status === 'review'),
    cards.map((t) => `${t.id}:${t.status}`).join(' | ') || 'none',
  );
  check('the list is capped at three', cards.length <= 3, `${cards.length} card(s)`);
  check(
    'cards are ordered by priority',
    cards.every((t, i) => i === 0 || (cards[i - 1]!.priority ?? 0) >= (t.priority ?? 0)),
    cards.map((t) => `P${t.priority}`).join(' | '),
  );

  // 3. The tap on a card opens TaskDetail by board slug + task id — do exactly that read.
  const first = cards[0];
  if (first && page.board) {
    const detail = await client.kanbanTask(page.board, first.id);
    check(
      'the tap target resolves (board slug + task id → card detail)',
      detail.task.id === first.id,
      `${page.board}/${detail.task.id}`,
    );
  } else {
    check('the tap target resolves (board slug + task id → card detail)', null, 'no active card on this fixture');
  }

  // 4. Empty answers mean no section: Home guards both blocks on `.length`, so the selectors must
  //    return an empty array rather than a placeholder row.
  check('an empty scheduler renders no «Ближайшие задания»', upcomingJobs([], now, 3).length === 0);
  check('an empty board renders no «Активные задачи»', activeCards([], 3).length === 0);

  // 5. The request budget: two sections, at most two reads per focus, zero while fresh.
  check(
    'a cold focus reads exactly two sections',
    JSON.stringify(dueSections({ cron: null, kanban: null }, now)) === JSON.stringify({ cron: true, kanban: true }),
  );
  check(
    'a focus inside the 30 s TTL reads nothing',
    JSON.stringify(dueSections({ cron: now, kanban: now }, now)) === JSON.stringify({ cron: false, kanban: false }),
  );

  if (failed) {
    console.log(`\nFAILED ${failed} check(s)`);
    process.exit(1);
  }
  console.log('ALL LIVE CHECKS PASSED');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
