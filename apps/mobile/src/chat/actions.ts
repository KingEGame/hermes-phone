/** Composer behaviour while the agent is running — pure, unit-tested. */

export type SendMode = 'queue' | 'steer';

export const SEND_MODES: Record<SendMode, { label: string; hint: string }> = {
  queue: { label: 'В очередь', hint: 'Уйдёт промптом после текущего хода' },
  steer: { label: 'Вклиниться', hint: 'Вставится после следующего вызова инструмента' },
};

/** What the send button actually sends. A bare slash command always goes through untouched. */
export function wrapSend(text: string, mode: SendMode, working: boolean): string {
  const body = text.trim();
  if (!body) return body;
  if (!working || body.startsWith('/')) return body;
  return mode === 'steer' ? `/steer ${body}` : `/queue ${body}`;
}

/** Stop is only meaningful while something is running. */
export function showStop(working: boolean): boolean {
  return working;
}

/** Toggle the mode; the label the bar shows next. */
export function toggleMode(mode: SendMode): SendMode {
  return mode === 'queue' ? 'steer' : 'queue';
}

/** Cards expire on the PC; the phone hides them on its own clock too. */
export function isExpired(expiresAt: number | null | undefined, now = Date.now()): boolean {
  return Boolean(expiresAt) && now > (expiresAt as number) * 1000;
}

/** "3:07" for a deadline a few minutes out, "" when there is none. */
export function timeLeft(expiresAt: number | null | undefined, now = Date.now()): string {
  if (!expiresAt) return '';
  const s = Math.max(0, Math.round((expiresAt as number) * 1000 - now) / 1000);
  if (s <= 0) return '0:00';
  const m = Math.floor(s / 60);
  return `${m}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
}
