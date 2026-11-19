import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { emptyMirror, type MirrorState } from '../bridge/mirror';
import type { Session } from '../bridge/types';
import { quickUrl } from '../navigation/quick';
import {
  WIDGET_IDLE,
  WIDGET_JUST_NOW,
  WIDGET_NO_ACTIVITY,
  WIDGET_OFFLINE,
  WIDGET_SYNCING,
  activityLine,
  agoLine,
  pluralForm,
  stateFromMirror,
  widgetLines,
  workingLine,
  type WidgetState,
} from './status';

const NOW = 1_800_000_000_000;

const read = (rel: string) => readFileSync(join(HERE, rel), 'utf8');
const fillNumber = (template: string, n: number) => template.replace(/%1\$[ds]/g, String(n));
const fillText = (template: string, text: string) => template.replace(/%1\$s/g, text);

const HERE = dirname(fileURLToPath(import.meta.url));
const MODULE = '../../modules/hermes-widget/';
const ANDROID = `${MODULE}android/src/main/`;
const KOTLIN = `${ANDROID}java/expo/modules/hermeswidget/`;
const BACKGROUND = '../../modules/hermes-background/android/src/main/java/expo/modules/hermesbackground/';

const state = (over: Partial<WidgetState> = {}): WidgetState => ({
  working: 0,
  lastAt: NOW - 120_000,
  connected: true,
  known: true,
  pcName: 'PC',
  ...over,
});

const session = (over: Partial<Session> = {}): Session => ({
  id: 'sid1',
  source: 'phone',
  title: 'chat',
  chatId: 'p_1',
  model: null,
  messageCount: 2,
  startedAt: '2026-11-19T09:00:00',
  updatedAt: '2026-11-19T09:01:00',
  endedAt: null,
  endReason: null,
  status: 'idle',
  lastRole: 'assistant',
  preview: 'hi',
  canSend: true,
  project: null,
  ...over,
});

describe('widget status line', () => {
  it('pluralises like Russian does, not like English', () => {
    assert.equal(workingLine(1), '1 сессия работает');
    assert.equal(workingLine(21), '21 сессия работает');
    assert.equal(workingLine(101), '101 сессия работает');
    assert.equal(workingLine(2), '2 сессии работают');
    assert.equal(workingLine(4), '4 сессии работают');
    assert.equal(workingLine(22), '22 сессии работают');
    assert.equal(workingLine(5), '5 сессий работают');
    assert.equal(workingLine(11), '11 сессий работают');
    assert.equal(workingLine(12), '12 сессий работают');
    assert.equal(workingLine(25), '25 сессий работают');
    assert.equal(workingLine(0), WIDGET_IDLE);
    assert.equal(pluralForm(11), 'many');
    assert.equal(pluralForm(12), 'many');
    assert.equal(pluralForm(13), 'many');
    assert.equal(pluralForm(14), 'many');
    assert.equal(pluralForm(111), 'many');
  });

  it('says offline rather than showing a count from a dead socket', () => {
    assert.deepEqual(widgetLines(state({ working: 3, connected: false }), NOW), {
      title: WIDGET_OFFLINE,
      subtitle: 'последняя активность · 2 мин назад',
    });
    // Right after a reconnect the count is unknown until the snapshot lands.
    assert.equal(widgetLines(state({ working: 0, known: false }), NOW).title, WIDGET_SYNCING);
    assert.equal(widgetLines(state({ working: 0 }), NOW).title, WIDGET_IDLE);
    assert.equal(widgetLines(state({ working: 3 }), NOW).title, '3 сессии работают');
  });

  it('keeps the last activity honest', () => {
    assert.equal(agoLine(0), WIDGET_JUST_NOW);
    assert.equal(agoLine(59_000), WIDGET_JUST_NOW);
    assert.equal(agoLine(60_000), '1 мин назад');
    assert.equal(agoLine(59 * 60_000), '59 мин назад');
    assert.equal(agoLine(60 * 60_000), '1 ч назад');
    assert.equal(agoLine(23 * 3_600_000), '23 ч назад');
    assert.equal(agoLine(24 * 3_600_000), '1 дн назад');
    assert.equal(agoLine(-5_000), WIDGET_JUST_NOW);
    assert.equal(activityLine(0, NOW), WIDGET_NO_ACTIVITY);
    assert.equal(activityLine(NOW - 3_600_000, NOW), 'последняя активность · 1 ч назад');
  });

  it('takes the app-side picture from the same snapshot the service reads', () => {
    const mirror: MirrorState = {
      ...emptyMirror,
      working: { s1: true, s2: true },
      sessions: [
        session({ id: 's1', updatedAt: '2026-11-19T09:05:00' }),
        session({ id: 's2', updatedAt: '2026-11-19T09:09:00' }),
      ],
    };
    const st = stateFromMirror(mirror, true, 'Workstation');
    assert.equal(st.working, 2);
    assert.equal(st.lastAt, Date.parse('2026-11-19T09:09:00'));
    assert.equal(st.connected, true);
    assert.equal(st.known, true);
    assert.equal(st.pcName, 'Workstation');
    // Nothing listed yet: no activity claim, no crash on an empty mirror.
    const empty = stateFromMirror(emptyMirror, false, '');
    assert.deepEqual(empty, { working: 0, lastAt: 0, connected: false, known: false, pcName: '' });
  });
});

describe('native mirror of the widget wording', () => {
  const strings = read(`${ANDROID}res/values/strings.xml`);

  const xmlString = (name: string): string => {
    const m = new RegExp(`<string name="${name}">([\\s\\S]*?)</string>`).exec(strings);
    assert.ok(m, `<string name="${name}"> in strings.xml`);
    return m![1];
  };
  const pluralItem = (name: string, quantity: string): string => {
    const block = new RegExp(`<plurals name="${name}">([\\s\\S]*?)</plurals>`).exec(strings);
    assert.ok(block, `<plurals name="${name}"> in strings.xml`);
    const m = new RegExp(`<item quantity="${quantity}">([\\s\\S]*?)</item>`).exec(block![1]);
    assert.ok(m, `<item quantity="${quantity}"> in ${name}`);
    return m![1];
  };

  it('says exactly what the TS side says', () => {
    assert.equal(xmlString('hermes_widget_idle'), WIDGET_IDLE);
    assert.equal(xmlString('hermes_widget_offline'), WIDGET_OFFLINE);
    assert.equal(xmlString('hermes_widget_syncing'), WIDGET_SYNCING);
    assert.equal(xmlString('hermes_widget_no_activity'), WIDGET_NO_ACTIVITY);
    assert.equal(xmlString('hermes_widget_just_now'), WIDGET_JUST_NOW);
  });

  it('formats the same numbers the same way', () => {
    for (const n of [1, 2, 3, 4, 5, 11, 21, 22, 25, 101]) {
      const form = pluralForm(n);
      assert.equal(fillNumber(pluralItem('hermes_widget_working', form), n), workingLine(n), `n=${n}`);
    }
    assert.equal(fillNumber(xmlString('hermes_widget_minutes'), 5), agoLine(5 * 60_000));
    assert.equal(fillNumber(xmlString('hermes_widget_hours'), 2), agoLine(2 * 3_600_000));
    assert.equal(fillNumber(xmlString('hermes_widget_days'), 3), agoLine(3 * 86_400_000));
    assert.equal(
      fillText(xmlString('hermes_widget_activity'), '5 мин назад'),
      activityLine(NOW - 5 * 60_000, NOW),
    );
  });

  it('renders through those resources, not a second copy of the text', () => {
    const text = read(`${KOTLIN}WidgetText.kt`);
    for (const id of [
      'hermes_widget_idle',
      'hermes_widget_offline',
      'hermes_widget_syncing',
      'hermes_widget_no_activity',
      'hermes_widget_just_now',
      'hermes_widget_minutes',
      'hermes_widget_hours',
      'hermes_widget_days',
      'hermes_widget_activity',
    ]) {
      assert.ok(text.includes(`R.string.${id}`), `WidgetText.kt reads ${id}`);
    }
    assert.ok(text.includes('R.plurals.hermes_widget_working'), 'WidgetText.kt reads the plurals');
    // Same floors as agoLine(): seconds → minutes at 60, minutes → hours at 60, hours → days at 24.
    assert.ok(text.includes('if (seconds < 60)'), 'just-now boundary');
    assert.ok(text.includes('if (minutes < 60)'), 'minutes boundary');
    assert.ok(text.includes('if (hours < 24)'), 'hours boundary');
  });

  it('keeps the tile no larger than what the model claims', () => {
    const provider = read(`${KOTLIN}HermesWidgetProvider.kt`);
    const layout = read(`${ANDROID}res/layout/hermes_widget.xml`);
    for (const [, id] of provider.matchAll(/R\.id\.(widget_[a-z_]+)/g)) {
      assert.ok(layout.includes(`@+id/${id}`), `layout has ${id}`);
    }
    assert.ok(provider.includes('R.string.hermes_widget_title'), 'falls back to the app name');
    assert.ok(provider.includes('WidgetText.lines('), 'renders through the mirrored rule');
  });
});

describe('widget data path', () => {
  it('opens the same deep links the launcher shortcuts fire', () => {
    const provider = read(`${KOTLIN}HermesWidgetProvider.kt`);
    assert.ok(provider.includes(quickUrl('new-chat')), '«Новый чат» is quick/new-chat');
    assert.ok(provider.includes(quickUrl('dictate')), '«Диктовка» is quick/dictate');
    assert.ok(provider.includes('Intent.ACTION_VIEW'), 'a plain ACTION_VIEW on the scheme');
    assert.ok(provider.includes('setOnClickPendingIntent(R.id.widget_action_refresh'), 'refresh is tappable');
  });

  it('speaks one contract with the background service', () => {
    const provider = read(`${KOTLIN}HermesWidgetProvider.kt`);
    const contract = read(`${BACKGROUND}WidgetContract.kt`);
    for (const action of ['expo.modules.hermeswidget.STATE', 'expo.modules.hermeswidget.REFRESH']) {
      assert.ok(provider.includes(action), `provider handles ${action}`);
      assert.ok(contract.includes(action), `service contract has ${action}`);
    }
    for (const extra of ['working', 'lastAt', 'connected', 'known', 'pcName']) {
      assert.ok(provider.includes(`EXTRA_`), 'extras named once in the provider');
      assert.ok(contract.includes(extra), `service contract carries ${extra}`);
    }
    const service = read(`${BACKGROUND}HermesBridgeService.kt`);
    assert.ok(service.includes('WidgetContract.ACTION_STATE'), 'the service pushes state');
    assert.ok(service.includes('WidgetContract.ACTION_REFRESH'), 'and listens for the tile tap');
    assert.ok(service.includes('"status.snapshot"'), 'the count comes from the PC snapshot');
    assert.ok(service.includes('widgetKnown = true'), 'a snapshot makes the count known');
    assert.ok(service.includes('widgetConnected = false'), 'a dead socket is not reported as live');
    assert.ok(service.includes('.setPackage(packageName)'), 'the broadcast stays inside the app');
  });

  it('is a real widget on the launcher, not just a module', () => {
    const manifest = read(`${ANDROID}AndroidManifest.xml`);
    assert.ok(manifest.includes('expo.modules.hermeswidget.HermesWidgetProvider'), 'provider declared');
    assert.ok(manifest.includes('android.appwidget.action.APPWIDGET_UPDATE'), 'update action');
    assert.ok(manifest.includes('android.appwidget.provider'), 'provider meta-data');
    assert.ok(manifest.includes('@xml/hermes_widget_info'), 'info resource');
    assert.ok(manifest.includes('android:exported="false"'), 'only this app talks to it');
    const info = read(`${ANDROID}res/xml/hermes_widget_info.xml`);
    assert.ok(info.includes('android:initialLayout="@layout/hermes_widget"'), 'initial layout');
    assert.ok(info.includes('android:updatePeriodMillis="1800000"'), 'half-hourly redraw of the relative time');
    assert.ok(info.includes('android:targetCellWidth="4"'), 'four cells wide');
  });

  it('exposes an optional native module, so tests and iOS keep working', () => {
    const config = JSON.parse(read(`${MODULE}expo-module.config.json`)) as {
      platforms: string[];
      android: { modules: string[] };
    };
    assert.deepEqual(config.platforms, ['android']);
    assert.deepEqual(config.android.modules, ['expo.modules.hermeswidget.HermesWidgetModule']);
    const index = read(`${MODULE}index.ts`);
    assert.ok(index.includes("requireOptionalNativeModule<NativeHermesWidget>('HermesWidget')"), 'optional lookup');
    assert.ok(index.includes('native?.setState('), 'no-op where native is missing');
    const module = read(`${KOTLIN}HermesWidgetModule.kt`);
    assert.ok(module.includes('Name("HermesWidget")'), 'the name the wrapper looks up');
    for (const fn of ['setState', 'refresh', 'hasWidgets', 'requestPin']) {
      assert.ok(module.includes(`Function("${fn}")`), `native ${fn}`);
      assert.ok(index.includes(fn), `wrapper ${fn}`);
    }
  });
});
