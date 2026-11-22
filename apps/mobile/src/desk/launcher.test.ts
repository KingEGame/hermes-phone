import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

const { addDeskLauncher } = require('../../plugins/with-desk-launcher.js') as {
  addDeskLauncher: (manifest: unknown) => unknown;
};

type Activity = { $: Record<string, string>; 'intent-filter'?: Array<{ category?: Array<{ $: Record<string, string> }> }> };

function manifest(activities: Activity[]) {
  return { manifest: { application: [{ $: { 'android:name': '.MainApplication' }, activity: activities }] } };
}

const main = (): Activity => ({
  $: { 'android:name': '.MainActivity', 'android:launchMode': 'singleTask' },
  'intent-filter': [
    {
      category: [{ $: { 'android:name': 'android.intent.category.LAUNCHER' } }],
    },
  ],
});

function mainActivity(m: unknown): Activity {
  const app = (m as ReturnType<typeof manifest>).manifest.application[0]!;
  const act = app.activity.find((a) => a.$['android:name'] === '.MainActivity');
  if (!act) throw new Error('MainActivity present');
  return act;
}

const categories = (act: Activity) =>
  (act['intent-filter'] ?? []).flatMap((f) => (f.category ?? []).map((c) => c.$['android:name']));

describe('desk launcher plugin', () => {
  it('adds a HOME + DEFAULT filter to .MainActivity, keeps the LAUNCHER filter and the launch mode', () => {
    const act = mainActivity(addDeskLauncher(manifest([main()])));
    assert.deepEqual(categories(act), [
      'android.intent.category.LAUNCHER',
      'android.intent.category.HOME',
      'android.intent.category.DEFAULT',
    ]);
    assert.equal(act.$['android:launchMode'], 'singleTask');
  });

  it('is idempotent: a second prebuild does not add a second HOME filter', () => {
    const act = mainActivity(addDeskLauncher(addDeskLauncher(manifest([main()]))));
    assert.equal(categories(act).filter((c) => c === 'android.intent.category.HOME').length, 1);
  });

  it('creates the intent-filter list when the activity has none', () => {
    const bare: Activity = { $: { 'android:name': '.MainActivity' } };
    const act = mainActivity(addDeskLauncher(manifest([bare])));
    assert.deepEqual(categories(act), ['android.intent.category.HOME', 'android.intent.category.DEFAULT']);
  });

  it('throws when .MainActivity is missing, instead of silently shipping no launcher', () => {
    assert.throws(() => addDeskLauncher(manifest([{ $: { 'android:name': '.Other' } }])), /MainActivity not found/);
  });
});
