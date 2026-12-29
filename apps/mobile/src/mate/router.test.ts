import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  FALLBACK_SAY,
  ROUTE_SCHEMA,
  SayStreamer,
  extractJson,
  parseRoute,
  partialRoute,
  stripThink,
} from './router';

describe('router: well-formed output', () => {
  it('a reply is a reply', () => {
    const r = parseRoute('{"route":"reply","say":"Привет! Чем помочь?"}');
    assert.deepEqual(r.route, { route: 'reply', say: 'Привет! Чем помочь?' });
    assert.equal(r.source, 'json');
    assert.deepEqual(r.fixes, []);
  });

  it('pc_task carries the task and the board flag', () => {
    const r = parseRoute('{"route":"pc_task","say":"Передаю на ПК.","task":"собери новую версию приложения и поставь","board":true}');
    assert.deepEqual(r.route, { route: 'pc_task', say: 'Передаю на ПК.', task: 'собери новую версию приложения и поставь', board: true });
  });

  it('pc_task without the board flag has none', () => {
    const r = parseRoute('{"route":"pc_task","say":"Ок","task":"проверь диск"}');
    assert.equal('board' in r.route, false);
  });

  it('pc_tool needs a valid tool name', () => {
    const r = parseRoute('{"route":"pc_tool","say":"Запускаю","tool":"git_status","task":"репозиторий hermes_phone"}');
    assert.deepEqual(r.route, { route: 'pc_tool', say: 'Запускаю', task: 'репозиторий hermes_phone', tool: 'git_status' });
  });

  it('remember carries the fact', () => {
    const r = parseRoute('{"route":"remember","say":"Запомнил.","task":"по средам созвон с коллегой в 10"}');
    assert.equal(r.route.route, 'remember');
    assert.equal(r.route.task, 'по средам созвон с коллегой в 10');
  });

  it('the schema lists exactly the four routes, route and say first and required', () => {
    assert.deepEqual(ROUTE_SCHEMA.properties.route.enum, ['reply', 'pc_task', 'pc_tool', 'remember']);
    assert.deepEqual(Object.keys(ROUTE_SCHEMA.properties).slice(0, 2), ['route', 'say']);
    assert.deepEqual(ROUTE_SCHEMA.required, ['route', 'say']);
    assert.equal(ROUTE_SCHEMA.additionalProperties, false);
  });
});

describe('router: what the 1.7B model really does (spike) is repaired', () => {
  it('a missing say is filled by a template for the route', () => {
    const t = parseRoute('{"route":"pc_task","task":"собери новую версию приложения и поставь"}');
    assert.equal(t.route.route, 'pc_task');
    assert.equal(t.route.say, 'Передаю на ПК: собери новую версию приложения и поставь');
    assert.deepEqual(t.fixes, ['say_filled']);
    const m = parseRoute('{"route":"remember","task":"по средам созвон"}');
    assert.equal(m.route.say, 'Запомню: по средам созвон');
    const tool = parseRoute('{"route":"pc_tool","tool":"disk_usage","task":"корень"}');
    assert.equal(tool.route.say, 'Прошу ПК запустить disk_usage.');
  });

  it('a long task is shortened in the spoken template only', () => {
    const task = 'сделай ' + 'очень '.repeat(40) + 'длинное дело';
    const r = parseRoute(JSON.stringify({ route: 'pc_task', task }));
    assert.ok(r.route.say.length < 100, r.route.say);
    assert.equal(r.route.task, task.replace(/\s+/g, ' '));
  });

  it('think blocks, code fences and chatter around the object are ignored', () => {
    const raw = '<think>надо подумать, это задача</think>\nВот ответ:\n```json\n{"route":"reply","say":"Готово."}\n```';
    assert.equal(parseRoute(raw).route.say, 'Готово.');
    assert.equal(stripThink('<think>никогда не закрыт'), '');
  });

  it('route aliases are understood', () => {
    assert.equal(parseRoute('{"route":"Task","say":"ок","task":"x"}').route.route, 'pc_task');
    assert.equal(parseRoute('{"route":"memory","say":"ок","task":"x"}').route.route, 'remember');
    assert.equal(parseRoute('{"route":"answer","say":"ок"}').route.route, 'reply');
  });

  it('braces and quotes inside strings do not confuse the extractor', () => {
    const raw = 'x {"route":"reply","say":"в коде есть } и \\"скобки\\" {"} y';
    assert.equal(extractJson(raw), '{"route":"reply","say":"в коде есть } и \\"скобки\\" {"}');
    assert.equal(parseRoute(raw).route.say, 'в коде есть } и "скобки" {');
  });

  it('control characters never reach the speaker', () => {
    const r = parseRoute('{"route":"reply","say":"привет\\u0000 мир\\u0007"}');
    assert.equal(r.route.say, 'привет мир');
  });

  it('say and task are capped', () => {
    const r = parseRoute(JSON.stringify({ route: 'pc_task', say: 'я'.repeat(2000), task: 'ы'.repeat(5000) }));
    assert.ok(r.route.say.length <= 400);
    assert.ok((r.route.task ?? '').length <= 1000);
  });
});

describe('router: safety — the PC only gets work from a complete, valid decision', () => {
  it('plain prose is a reply, never an action', () => {
    const r = parseRoute('Конечно, сейчас всё соберу и поставлю на телефон!');
    assert.deepEqual(r.route, { route: 'reply', say: 'Конечно, сейчас всё соберу и поставлю на телефон!' });
    assert.equal(r.source, 'text');
  });

  it('a truncated object yields only its spoken part, as a reply', () => {
    const r = parseRoute('{"route":"pc_task","say":"Передаю на ПК: удали все файлы","task":"удали все фай');
    assert.equal(r.route.route, 'reply');
    assert.equal(r.route.say, 'Передаю на ПК: удали все файлы');
    assert.equal('task' in r.route, false);
    assert.deepEqual(r.fixes, ['truncated_say_only']);
  });

  it('a truncated object with no say is the fallback phrase', () => {
    const r = parseRoute('{"route":"pc_task","task":"удали');
    assert.equal(r.route.route, 'reply');
    assert.equal(r.route.say, FALLBACK_SAY);
  });

  it('an unknown route word is never guessed into an action', () => {
    const r = parseRoute('{"route":"delete_everything","say":"ок","task":"удали всё"}');
    assert.equal(r.route.route, 'reply');
    assert.equal(r.route.task, undefined);
    assert.ok(r.fixes.includes('guess_not_acted_on'));
  });

  it('a missing route with a task is not an action either', () => {
    const r = parseRoute('{"say":"ок","task":"удали всё"}');
    assert.equal(r.route.route, 'reply');
  });

  it('pc_task / remember without a task become replies', () => {
    for (const route of ['pc_task', 'remember']) {
      const r = parseRoute(JSON.stringify({ route, say: 'Сделаю.' }));
      assert.equal(r.route.route, 'reply', route);
      assert.equal(r.route.say, 'Сделаю.');
      assert.ok(r.fixes.includes('no_task_downgraded'));
    }
  });

  it('a pc_tool with a bad name becomes a pc_task (text) or a reply (nothing to send)', () => {
    const a = parseRoute('{"route":"pc_tool","say":"ок","tool":"rm -rf /; x","task":"корень"}');
    assert.equal(a.route.route, 'pc_task');
    assert.equal(a.route.task, 'корень');
    assert.equal('tool' in a.route, false);
    const b = parseRoute('{"route":"pc_tool","say":"ок","tool":"../etc"}');
    assert.equal(b.route.route, 'reply');
  });

  it('a tool name is normalised but never invented', () => {
    assert.equal(parseRoute('{"route":"pc_tool","say":"ок","tool":"Git-Status","task":"x"}').route.tool, 'git_status');
  });

  it('board is only honoured for pc_task', () => {
    const r = parseRoute('{"route":"remember","say":"ок","task":"x","board":true}');
    assert.equal('board' in r.route, false);
    assert.equal(parseRoute('{"route":"pc_task","say":"ок","task":"x","board":"true"}').route.board, true);
  });

  it('empty, null and array output are the fallback phrase', () => {
    for (const raw of ['', '   ', '<think>только мысли</think>', '[]', '{}']) {
      const r = parseRoute(raw);
      assert.equal(r.route.route, 'reply', raw);
      assert.ok(r.route.say.length > 0, raw);
    }
    assert.equal(parseRoute(undefined as unknown as string).route.say, FALLBACK_SAY);
  });

  it('never throws and never returns an empty say, on any garbage', () => {
    const junk = ['{', '}', '{"route":', '{"route":"reply","say":', '"', '\\', '{"say":{"a":1}}', '{"route":5,"say":7}', '<think>', '```', '{{{{', '\u0000\u0001', '{"route":"reply","say":"' + '\\'.repeat(3)];
    for (const raw of junk) {
      const r = parseRoute(raw);
      assert.ok(r.route.say.length > 0, JSON.stringify(raw));
      assert.ok(['reply', 'pc_task', 'pc_tool', 'remember'].includes(r.route.route));
      if (r.route.route !== 'reply') assert.ok(r.route.task, JSON.stringify(raw));
    }
  });
});

describe('router: streaming the first sentence', () => {
  it('reads the route and the decoded say from a half-written object', () => {
    assert.deepEqual(partialRoute('{"route":"reply","say":"Привет'), { route: 'reply', say: 'Привет', closed: false });
    assert.deepEqual(partialRoute('{"route":"reply","say":"a \\"b\\" c\\n d"}'), { route: 'reply', say: 'a "b" c  d', closed: true });
    assert.equal(partialRoute('{"route":"reply","say":"\\u041f\\u0440').say, 'Пр'); // unfinished \\u escape is waited for
    assert.equal(partialRoute('{"route":"reply","say":"x\\').say, 'x');
    assert.equal(partialRoute('{"rou').route, null);
  });

  it('hands out each finished sentence once, then the tail when the string closes', () => {
    const s = new SayStreamer();
    const full = '{"route":"reply","say":"Привет. Сегодня вторник! А завтра среда"}';
    const got: string[] = [];
    for (let i = 1; i <= full.length; i += 1) got.push(...s.push(full.slice(0, i)));
    assert.deepEqual(got, ['Привет.', 'Сегодня вторник!', 'А завтра среда']);
    assert.equal(s.rest('Привет. Сегодня вторник! А завтра среда'), '');
  });

  it('does not split a number or wait for a sentence that is not finished', () => {
    const s = new SayStreamer();
    assert.deepEqual(s.push('{"route":"reply","say":"Курс 3.5 рубля'), []);
    assert.deepEqual(s.push('{"route":"reply","say":"Курс 3.5 рубля. И'), ['Курс 3.5 рубля.']);
    assert.deepEqual(s.push('{"route":"reply","say":"Курс 3.5 рубля. И ещё"}'), ['И ещё']);
  });

  it('never speaks early for the PC routes (the spoken text depends on the delivery)', () => {
    const s = new SayStreamer();
    const full = '{"route":"pc_task","say":"Передаю. Уже начал.","task":"x"}';
    for (let i = 1; i <= full.length; i += 1) assert.deepEqual(s.push(full.slice(0, i)), []);
    assert.equal(s.rest('Передаю. Уже начал.'), 'Передаю. Уже начал.');
  });

  it('rest() is what the validator kept beyond what was spoken, and never repeats it', () => {
    const s = new SayStreamer();
    s.push('{"route":"reply","say":"Раз. Два три');
    assert.equal(s.rest('Раз. Два три'), 'Два три');
    // validator rewrote the text differently from the stream: say nothing twice
    const t = new SayStreamer();
    t.push('{"route":"reply","say":"Раз. Два');
    assert.equal(t.rest('Совсем другой текст'), '');
  });
});
