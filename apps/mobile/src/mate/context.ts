/**
 * What the phone's own Mate puts in front of the model: the system prompt, a few facts about the owner, the last
 * lines of the talk and the one new utterance — squeezed into a small token budget. Pure.
 *
 * Why a budget: the spike measured ≈ 1 s of waiting per 100 prompt tokens on the Pixel 7 (Qwen3 1.7B, 4 threads).
 * So the prompt is split into a STABLE prefix (system + facts: llama.cpp keeps its KV cache between turns, only the
 * new tail is paid for) and a small tail that changes every turn (recent lines + clock + PC state + the utterance).
 * Anything that changes per turn therefore goes into the LAST user message, never into the system message.
 */
import type { ChatMessage, MemoryFact, PcState, Turn } from './types';

/** Context window the model is loaded with (`n_ctx`). */
export const N_CTX = 2048;
/** Tokens the answer may use (`n_predict`): a JSON object with one or two spoken sentences. */
export const MAX_ANSWER_TOKENS = 160;

/** Token budgets of the prompt's parts; their sum plus the answer stays well under {@link N_CTX}. */
export const BUDGET = {
  system: 260,
  facts: 380,
  history: 420,
  tail: 200,
} as const;

/** Rough token count. Cyrillic costs ~2.5 characters per token on Qwen3's tokenizer; plan on the pessimistic side. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 2.5);
}

export const SYSTEM_PROMPT = [
  'Ты — Mate, голосовой помощник владельца на его телефоне; тяжёлую работу делает ПК с Hermes.',
  'Говори по-русски, коротко: 1–2 фразы вслух, без списков и разметки.',
  'Ответ — только JSON {"route","say","task"}.',
  'route:',
  '- reply: отвечаешь сам (разговор, уточнение, память, состояние ПК ниже).',
  '- pc_task: нужна работа на ПК (код, файлы, сборка). task — что сделать, самодостаточно; долгое дело — board=true.',
  '- pc_tool: один инструмент ПК: tool — имя, task — аргументы словами.',
  '- remember: просьба запомнить; task — факт одной фразой.',
  'say — что сказать вслух. Не выдумывай про ПК и память: не знаешь — так и скажи.',
  '/no_think',
].join('\n');

const TEMPLATE_TOKENS = /<\|[a-z_]+\|>|<\/?think>|<\/?(?:tool_call|tool_response)>/gi;

/** A line of owner text (fact, utterance) made safe for a chat prompt: no template tokens, one line, capped. */
export function sanitize(text: string, maxChars: number): string {
  // eslint-disable-next-line no-control-regex
  const s = text.replace(TEMPLATE_TOKENS, ' ').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').replace(/\s+/g, ' ').trim();
  return s.length > maxChars ? `${s.slice(0, maxChars - 1).trimEnd()}…` : s;
}

/** Pinned first, then as the PC ordered them (newest first); each as one short line; stops at the token budget. */
export function compactFacts(facts: readonly MemoryFact[], budgetTokens: number = BUDGET.facts): string[] {
  const ordered = [...facts].sort((a, b) => Number(b.pinned) - Number(a.pinned));
  const lines: string[] = [];
  let used = 0;
  const seen = new Set<string>();
  for (const f of ordered) {
    const title = sanitize(f.title, 80);
    const text = sanitize(f.text, 220);
    const line = text && title && !text.startsWith(title.replace(/…$/, '')) ? `- ${title}: ${text}` : `- ${text || title}`;
    if (line === '- ' || seen.has(line)) continue;
    const cost = estimateTokens(line) + 1;
    if (used + cost > budgetTokens) {
      if (lines.length === 0) continue; // one huge fact must not hide all the smaller ones
      break;
    }
    seen.add(line);
    lines.push(line);
    used += cost;
  }
  return lines;
}

/** The stable part: persona + rules + what Mate knows about the owner. Identical text = the KV cache is reused. */
export function systemMessage(facts: readonly MemoryFact[], budgetTokens: number = BUDGET.facts): ChatMessage {
  const lines = compactFacts(facts, budgetTokens);
  const content = lines.length ? `${SYSTEM_PROMPT}\n\nЧто ты знаешь о владельце:\n${lines.join('\n')}` : SYSTEM_PROMPT;
  return { role: 'system', content };
}

/** The last lines of the talk that fit the budget, oldest first, always starting with the owner's turn. */
export function trimHistory(turns: readonly Turn[], budgetTokens: number = BUDGET.history, maxTurns = 10): ChatMessage[] {
  const picked: Turn[] = [];
  let used = 0;
  for (let i = turns.length - 1; i >= 0 && picked.length < maxTurns; i -= 1) {
    const t = turns[i];
    const text = sanitize(t.text, 400);
    if (!text) continue;
    const cost = estimateTokens(text) + 4;
    if (used + cost > budgetTokens) break;
    picked.push({ ...t, text });
    used += cost;
  }
  picked.reverse();
  while (picked.length && picked[0].role !== 'user') picked.shift();
  // Two owner lines in a row (a reply that failed) are fine for the template; two assistant lines are merged.
  const out: ChatMessage[] = [];
  for (const t of picked) {
    const last = out[out.length - 1];
    if (last && last.role === t.role && t.role === 'assistant') last.content = `${last.content} ${t.text}`;
    else out.push({ role: t.role, content: t.text });
  }
  return out;
}

/** One line about the PC for the tail of the prompt. */
export function pcLine(pc: PcState): string {
  if (!pc.online) return 'ПК: нет связи — задачи уйдут в очередь и будут переданы, когда связь появится.';
  const parts = ['ПК: на связи'];
  if (pc.working != null) parts.push(pc.working > 0 ? `в работе ${pc.working}` : 'ничего не в работе');
  if (pc.waiting) parts.push(`ждут вас: ${pc.waiting}`);
  return parts.join(', ');
}

const DAYS = ['воскресенье', 'понедельник', 'вторник', 'среда', 'четверг', 'пятница', 'суббота'];

/** `[сейчас: вторник, 14:05. ПК: …]` — the per-turn facts, in the same message as the utterance. */
export function tailLine(now: Date, pc: PcState): string {
  const hh = String(now.getHours()).padStart(2, '0');
  const mm = String(now.getMinutes()).padStart(2, '0');
  return `[сейчас: ${DAYS[now.getDay()]}, ${hh}:${mm}. ${pcLine(pc)}]`;
}

export interface BuildInput {
  facts: readonly MemoryFact[];
  history: readonly Turn[];
  pc: PcState;
  utterance: string;
  now: Date;
}

export interface BuiltPrompt {
  messages: ChatMessage[];
  /** Estimated prompt size, system included. */
  tokens: number;
}

/** system (stable) → recent lines → one user message: the clock/PC line and what the owner just said. */
export function buildMessages(input: BuildInput): BuiltPrompt {
  const system = systemMessage(input.facts);
  const utterance = sanitize(input.utterance, 600);
  const tail: ChatMessage = { role: 'user', content: `${tailLine(input.now, input.pc)}\n${utterance}` };
  let history = trimHistory(input.history);
  const room = N_CTX - MAX_ANSWER_TOKENS - 64;
  const size = (h: ChatMessage[]) => [system, ...h, tail].reduce((n, m) => n + estimateTokens(m.content) + 4, 0);
  // A fact-heavy prompt plus a long utterance must still fit the window: shed the oldest lines first.
  while (history.length && size(history) > room) history = history.slice(1);
  while (history.length && history[0].role !== 'user') history = history.slice(1);
  const messages = [system, ...history, tail];
  return { messages, tokens: size(history) };
}
