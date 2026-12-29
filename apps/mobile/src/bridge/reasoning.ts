/**
 * Thinking depth for a chat.
 *
 * The gateway owns the eight levels (`none` … `ultra`) and clamps a level per model — the phone
 * never narrows that. It only offers three stops a person can reason about (fast / normal / deep)
 * for *setting* a depth, and reports back the level the gateway actually recorded, spelled out
 * (`none` and `minimal` are their own names, never "Fast").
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

/**
 * How a gateway level is spelled in the header. The two lowest levels are named for what they are
 * rather than folded into the "Fast" stop: `none` really is *no* thinking and `minimal` is its own
 * setting, so a chat running on either must not claim it is running the `low` stop.
 */
const LEVEL_LABELS: Record<ReasoningLevel, string> = {
  none: 'Без размышлений',
  minimal: 'Минимум',
  low: 'Fast',
  medium: 'Normal',
  high: 'Deep',
  xhigh: 'Deep',
  max: 'Deep',
  ultra: 'Deep',
};

/** Label for a level (`''` when it is unknown — never invent a depth for a chat). */
export function reasoningLabel(level?: string | null): string {
  const word = wrapReasoning(level);
  return word ? LEVEL_LABELS[word] : '';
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
