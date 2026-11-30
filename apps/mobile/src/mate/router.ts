/**
 * The router: turns what the small on-device model printed into ONE validated decision — answer myself, hand a
 * task to the PC, call a PC tool, or remember something. Pure; the model is never trusted.
 *
 * The spike (docs/research/2026-11-29-mate-phone-llm-spike.md) measured Qwen3 1.7B: the route is right, but the
 * JSON is sometimes incomplete (`say` missing). So:
 *
 *  - llama.cpp is given {@link ROUTE_SCHEMA} (grammar-constrained output), and
 *  - {@link parseRoute} still repairs whatever arrives (think blocks, fences, a missing `say`, an unknown route).
 *
 * Safety invariant (tested): the PC only gets work from a COMPLETE, valid decision. Anything the parser had to
 * guess about — plain prose, a truncated object, a task-less `pc_task` — becomes a spoken `reply`, never an
 * action on the PC.
 */
import { ROUTE_KINDS, type Route, type RouteKind } from './types';

/** JSON schema handed to llama.cpp (`response_format`): property ORDER is the order the model writes them. */
export const ROUTE_SCHEMA = {
  type: 'object',
  properties: {
    route: { type: 'string', enum: [...ROUTE_KINDS] },
    say: { type: 'string' },
    task: { type: 'string' },
    tool: { type: 'string' },
    board: { type: 'boolean' },
  },
  required: ['route', 'say'],
  additionalProperties: false,
} as const;

export const MAX_SAY = 400;
export const MAX_TASK = 1000;
export const TOOL_NAME = /^[a-z][a-z0-9_]{1,47}$/;

/** Spoken when the model said nothing usable. */
export const FALLBACK_SAY = 'Не разобрал ответ. Повторите, пожалуйста.';

export type RouteSource = 'json' | 'text' | 'empty';

export interface RouteResult {
  route: Route;
  source: RouteSource;
  /** What had to be repaired or downgraded (for logs and tests; never shown to the owner). */
  fixes: string[];
}

const ALIASES: Record<string, RouteKind> = {
  reply: 'reply',
  answer: 'reply',
  say: 'reply',
  chat: 'reply',
  pc_task: 'pc_task',
  task: 'pc_task',
  pctask: 'pc_task',
  'pc-task': 'pc_task',
  pc_tool: 'pc_tool',
  tool: 'pc_tool',
  pctool: 'pc_tool',
  'pc-tool': 'pc_tool',
  remember: 'remember',
  memory: 'remember',
  memorize: 'remember',
};

/** Qwen3 may open a `<think>` block even with /no_think; drop it (an unclosed one eats the rest). */
export function stripThink(raw: string): string {
  return raw.replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/<think>[\s\S]*$/i, '').trim();
}

/** The first balanced top-level `{…}` of the text (fences and chatter around it ignored), or null. */
export function extractJson(raw: string): string | null {
  const text = stripThink(raw);
  const start = text.indexOf('{');
  if (start < 0) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

function clean(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  // The spoken text and the task are one paragraph: control characters (a model's stray \u0000) never reach TTS.
  // eslint-disable-next-line no-control-regex
  const s = value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s;
}

/** A short, word-cut excerpt for spoken templates. */
export function shorten(text: string, max = 80): string {
  const t = text.replace(/\s+/g, ' ').trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max);
  const space = cut.lastIndexOf(' ');
  return `${(space > max / 2 ? cut.slice(0, space) : cut).replace(/[\s,;:—-]+$/, '')}…`;
}

/** What Mate says when the model gave no `say` (spike: the 1.7B model skipped it for `pc_task`). */
export function sayTemplate(kind: RouteKind, task?: string, tool?: string): string {
  switch (kind) {
    case 'pc_task':
      return `Передаю на ПК: ${shorten(task ?? '')}`;
    case 'pc_tool':
      return `Прошу ПК запустить ${tool ?? 'инструмент'}.`;
    case 'remember':
      return `Запомню: ${shorten(task ?? '')}`;
    default:
      return FALLBACK_SAY;
  }
}

function asBool(v: unknown): boolean | undefined {
  if (typeof v === 'boolean') return v;
  if (v === 'true') return true;
  if (v === 'false') return false;
  return undefined;
}

function fromObject(obj: Record<string, unknown>): RouteResult {
  const fixes: string[] = [];
  const task = clean(obj.task, MAX_TASK);
  const toolRaw = clean(obj.tool, 64).toLowerCase().replace(/[\s-]+/g, '_');
  let say = clean(obj.say, MAX_SAY);

  const asked = typeof obj.route === 'string' ? ALIASES[obj.route.trim().toLowerCase()] : undefined;
  let kind: RouteKind;
  if (asked) kind = asked;
  else {
    kind = toolRaw && task ? 'pc_tool' : task ? 'pc_task' : 'reply';
    fixes.push('route_inferred');
    // Inferring an ACTION from an unknown route word is a guess: only a reply is safe to act on.
    if (kind !== 'reply') {
      fixes.push('guess_not_acted_on');
      kind = 'reply';
    }
  }

  let tool: string | undefined;
  if (kind === 'pc_tool') {
    if (TOOL_NAME.test(toolRaw)) tool = toolRaw;
    else if (task) {
      fixes.push('tool_invalid_became_task');
      kind = 'pc_task';
    } else {
      fixes.push('tool_invalid');
      kind = 'reply';
    }
  }
  if ((kind === 'pc_task' || kind === 'pc_tool' || kind === 'remember') && !task) {
    fixes.push('no_task_downgraded');
    kind = 'reply';
    tool = undefined;
  }

  if (!say) {
    fixes.push('say_filled');
    say = sayTemplate(kind, task, tool);
  }
  const route: Route = { route: kind, say };
  if (kind !== 'reply') route.task = task;
  if (kind === 'pc_tool') route.tool = tool;
  if (kind === 'pc_task' && asBool(obj.board) === true) route.board = true;
  return { route, source: 'json', fixes };
}

/** Pull the `say` text out of a truncated object (`{"route":"reply","say":"Привет, как…`). */
function salvageSay(text: string): string {
  const m = /"say"\s*:\s*"((?:[^"\\]|\\.)*)/.exec(text);
  if (!m) return '';
  try {
    return clean(JSON.parse(`"${m[1]}"`), MAX_SAY);
  } catch {
    return clean(m[1].replace(/\\n/g, ' ').replace(/\\"/g, '"'), MAX_SAY);
  }
}

/** The one entry point: never throws, never returns an empty `say`, never invents an action. */
export function parseRoute(raw: string): RouteResult {
  const text = stripThink(typeof raw === 'string' ? raw : '');
  if (!text) return { route: { route: 'reply', say: FALLBACK_SAY }, source: 'empty', fixes: ['empty'] };

  const json = extractJson(text);
  if (json) {
    try {
      const parsed: unknown = JSON.parse(json);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return fromObject(parsed as Record<string, unknown>);
    } catch {
      /* fall through to the text paths */
    }
  }

  const unfenced = text.replace(/^```[a-z]*\s*/i, '').replace(/```\s*$/, '').trim();
  if (unfenced.startsWith('{')) {
    // Cut off by the token limit (or malformed): only the spoken part is safe to use.
    const say = salvageSay(unfenced);
    if (say) return { route: { route: 'reply', say }, source: 'json', fixes: ['truncated_say_only'] };
    return { route: { route: 'reply', say: FALLBACK_SAY }, source: 'empty', fixes: ['unparseable'] };
  }
  // Plain prose: a chatty model that ignored the format. Speak it; do nothing on the PC.
  return { route: { route: 'reply', say: clean(unfenced, MAX_SAY) || FALLBACK_SAY }, source: 'text', fixes: ['plain_text_is_reply'] };
}

// ── streaming the first sentence ────────────────────────────────────────────

/** What can be read from a half-written route object. */
export interface PartialRoute {
  route: string | null;
  /** The decoded part of `say` written so far. */
  say: string;
  /** The closing quote of `say` has been written. */
  closed: boolean;
}

const ESCAPES: Record<string, string> = { n: ' ', t: ' ', r: ' ', '"': '"', '\\': '\\', '/': '/', b: '', f: '' };

export function partialRoute(acc: string): PartialRoute {
  const text = stripThink(acc);
  const routeM = /"route"\s*:\s*"([a-zA-Z_-]*)"/.exec(text);
  const sayAt = /"say"\s*:\s*"/.exec(text);
  const out: PartialRoute = { route: routeM ? routeM[1].toLowerCase() : null, say: '', closed: false };
  if (!sayAt) return out;
  let i = sayAt.index + sayAt[0].length;
  let say = '';
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"') {
      out.closed = true;
      break;
    }
    if (ch === '\\') {
      const next = text[i + 1];
      if (next === undefined) break; // escape not finished yet
      if (next === 'u') {
        const hex = text.slice(i + 2, i + 6);
        if (hex.length < 4) break;
        say += /^[0-9a-fA-F]{4}$/.test(hex) ? String.fromCharCode(parseInt(hex, 16)) : '';
        i += 6;
        continue;
      }
      say += ESCAPES[next] ?? next;
      i += 2;
      continue;
    }
    say += ch;
    i += 1;
  }
  out.say = say;
  return out;
}

/**
 * Hands out the finished sentences of `say` as the model writes them, so TTS can start on the first one (the spike:
 * ~4 s for a whole turn, much less to the first sentence). ONLY for `route: "reply"` — for the other routes the
 * spoken text depends on what the PC says to the delivery, so nothing is spoken early.
 */
export class SayStreamer {
  private emitted = 0;
  private spoken: string[] = [];

  /** Feed the whole text so far; get the sentences completed since the last call. */
  push(acc: string): string[] {
    const p = partialRoute(acc);
    if (p.route !== 'reply') return [];
    const out: string[] = [];
    const say = p.say;
    const re = /[.!?…]+(?=\s)/g;
    re.lastIndex = this.emitted;
    let m: RegExpExecArray | null;
    while ((m = re.exec(say)) !== null) {
      const end = m.index + m[0].length;
      const sentence = say.slice(this.emitted, end).trim();
      if (sentence) out.push(sentence);
      this.emitted = end;
    }
    if (p.closed && this.emitted < say.length) {
      const tail = say.slice(this.emitted).trim();
      if (tail) out.push(tail);
      this.emitted = say.length;
    }
    this.spoken.push(...out);
    return out;
  }

  /** Everything handed out so far, one string. */
  spokenText(): string {
    return this.spoken.join(' ');
  }

  /** The part of the validated `finalSay` that was not handed out yet (what the caller still has to speak). */
  rest(finalSay: string): string {
    const said = this.spokenText().replace(/\s+/g, ' ').trim();
    const full = finalSay.replace(/\s+/g, ' ').trim();
    if (!said) return full;
    if (full.startsWith(said)) return full.slice(said.length).trim();
    // The validator cut or repaired the text differently from the stream: do not repeat what was already said.
    return '';
  }
}
