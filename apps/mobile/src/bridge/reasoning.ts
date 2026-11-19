/**
 * Thinking depth for a chat.
 *
 * The gateway owns the eight levels (`none` … `ultra`) and clamps a level per model — the phone
 * never narrows that. It only offers three stops a person can reason about (fast / normal / deep)
 * and remembers which stop a gateway level lands on, so the sheet can show the truth it was told.
 */

export const REASONING_LEVELS = [
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
] as const;

export type ReasoningLevel = (typeof REASONING_LEVELS)[number];

export type ReasoningChoice = 'fast' | 'normal' | 'deep';

export const REASONING_CHOICES: { key: ReasoningChoice; label: string; level: ReasoningLevel }[] = [
  { key: 'fast', label: 'Fast', level: 'low' },
  { key: 'normal', label: 'Normal', level: 'medium' },
  { key: 'deep', label: 'Deep', level: 'high' },
];

/** The stop a level sits on; `deep` also covers xhigh/max/ultra (the gateway clamps them). */
export function choiceForLevel(level?: string | null): ReasoningChoice {
  const word = wrapReasoning(level) ?? 'medium';
  if (word === 'medium') return 'normal';
  if (word === 'high' || word === 'xhigh' || word === 'max' || word === 'ultra') return 'deep';
  return 'fast';
}

export function levelForChoice(choice: ReasoningChoice): ReasoningLevel {
  return REASONING_CHOICES.find((c) => c.key === choice)?.level ?? 'medium';
}

/** Label for a stop (`''` when the level is unknown — never invent a depth for a chat). */
export function reasoningLabel(level?: string | null): string {
  const word = wrapReasoning(level);
  if (!word) return '';
  return REASONING_CHOICES.find((c) => c.key === choiceForLevel(word))?.label ?? '';
}

/**
 * Normalize what the gateway reports (or what a person typed) into the wire word, or `null` when it
 * is not a level at all. The gateway's own aliases for "off" (`false`, `disabled`) collapse to
 * `none`; anything else unknown is dropped rather than sent as a typo the gateway would ignore.
 */
export function wrapReasoning(level?: string | null): ReasoningLevel | null {
  const word = String(level ?? '').trim().toLowerCase();
  if (!word) return null;
  if (word === 'false' || word === 'disabled' || word === 'off') return 'none';
  return (REASONING_LEVELS as readonly string[]).includes(word) ? (word as ReasoningLevel) : null;
}
