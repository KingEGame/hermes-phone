/**
 * Face spec (MP-N4): the TypeScript twin of Mate's `outputs/face/spec.py`.
 *
 * The data is `assets/expressions.json`, the PC's `runtime/face/expressions.toml` converted 1:1 by
 * `scripts/face_export_for_node.py` (Mate repo). Field names stay snake_case, as in the JSON and in the
 * Python dataclasses, so the motion golden vectors compare key for key. Pure: no React, no native.
 */

/** The 13 names, same tuple and order as `engines/expression.py` EXPRESSIONS. */
export const EXPRESSIONS = [
  'calm',
  'listening',
  'thinking',
  'speaking',
  'waiting',
  'joy',
  'problem',
  'focus',
  'away',
  'sleep',
  'surprise',
  'search',
  'pensive',
] as const;
export type ExpressionName = (typeof EXPRESSIONS)[number];

/** System states whose eyes or mouth turn into a symbol (spec.py GLYPH_STATES). */
export const GLYPH_STATES: readonly string[] = ['thinking', 'search', 'sleep', 'problem', 'listening'];
export const MODES = ['steady', 'pulse', 'running'] as const;
export type Mode = (typeof MODES)[number];
export const GAZES = ['glance', 'owner', 'up_side', 'scan', 'side', 'center', 'down'] as const;

export const BLINK_MIN_S = 0.5;
export const BLINK_MAX_S = 30.0;
export const EYE_OFFSET_MAX = 0.15;
export const BROW_OFFSET_MAX = 0.2;
export const MOUTH_OFFSET_MAX = 0.2;

export interface Eyes {
  openness: number;
  shape: string;
  pupil_size: number;
  pupil_x: number;
  pupil_y: number;
  lid_angle: number;
  lower_lid: number;
  offset_x: number;
  offset_y: number;
}
export interface Brows {
  height: number;
  angle: number;
  offset_y_left: number;
  offset_y_right: number;
}
export interface Mouth {
  curve: number;
  openness: number;
  offset_x: number;
  offset_y: number;
}
export interface Colour {
  hue: number;
  saturation: number;
  mode: Mode;
}
export interface Behaviour {
  blink_s: [number, number];
  gaze: string;
  micro_motion: number;
  float: number;
}
export interface Expression {
  name: string;
  caption: string;
  eyes: Eyes;
  brows: Brows;
  mouth: Mouth;
  colour: Colour;
  behaviour: Behaviour;
}
export type FaceSpec = Readonly<Record<string, Expression>>;

type Range = readonly [number, number];
const RANGES: Record<string, Record<string, Range>> = {
  eyes: {
    openness: [0, 1],
    pupil_size: [0, 1],
    pupil_x: [-1, 1],
    pupil_y: [-1, 1],
    lid_angle: [-1, 1],
    lower_lid: [0, 1],
    offset_x: [-EYE_OFFSET_MAX, EYE_OFFSET_MAX],
    offset_y: [-EYE_OFFSET_MAX, EYE_OFFSET_MAX],
  },
  brows: {
    height: [-1, 1],
    angle: [-1, 1],
    offset_y_left: [-BROW_OFFSET_MAX, BROW_OFFSET_MAX],
    offset_y_right: [-BROW_OFFSET_MAX, BROW_OFFSET_MAX],
  },
  mouth: {
    curve: [-1, 1],
    openness: [0, 1],
    offset_x: [-MOUTH_OFFSET_MAX, MOUTH_OFFSET_MAX],
    offset_y: [-MOUTH_OFFSET_MAX, MOUTH_OFFSET_MAX],
  },
  colour: { hue: [0, 360], saturation: [0, 1] },
  behaviour: { micro_motion: [0, 1], float: [0, 1] },
};
const ENUMS: Record<string, Record<string, readonly string[]>> = {
  eyes: { shape: ['round'] },
  colour: { mode: MODES },
  behaviour: { gaze: GAZES },
};
/** Fields a file may leave out (the value is the default): same list as spec.py OPTIONAL. */
const OPTIONAL: Record<string, Record<string, number>> = {
  eyes: { lower_lid: 0, offset_x: 0, offset_y: 0 },
  brows: { offset_y_left: 0, offset_y_right: 0 },
  mouth: { offset_x: 0, offset_y: 0 },
  behaviour: { float: 0 },
};
const SECTIONS = ['eyes', 'brows', 'mouth', 'colour', 'behaviour'] as const;

type Dict = Record<string, unknown>;
const isDict = (v: unknown): v is Dict => typeof v === 'object' && v !== null && !Array.isArray(v);
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

function checkSection(where: string, section: string, body: Dict): string[] {
  const errors: string[] = [];
  const allowed = new Set([...Object.keys(RANGES[section] ?? {}), ...Object.keys(ENUMS[section] ?? {})]);
  if (section === 'behaviour') allowed.add('blink_s');
  for (const key of Object.keys(body)) if (!allowed.has(key)) errors.push(`${where}.${section}: unknown key '${key}'`);
  for (const [field, [lo, hi]] of Object.entries(RANGES[section] ?? {})) {
    const v = body[field];
    if (v === undefined) {
      if (!(field in (OPTIONAL[section] ?? {}))) errors.push(`${where}.${section}.${field}: missing`);
    } else if (!isNum(v)) errors.push(`${where}.${section}.${field}: must be a number`);
    else if (v < lo || v > hi) errors.push(`${where}.${section}.${field}: ${v} is outside ${lo}..${hi}`);
  }
  for (const [field, choices] of Object.entries(ENUMS[section] ?? {})) {
    const v = body[field];
    if (v === undefined) errors.push(`${where}.${section}.${field}: missing`);
    else if (typeof v !== 'string' || !choices.includes(v)) errors.push(`${where}.${section}.${field}: '${String(v)}' is not one of ${choices.join(', ')}`);
  }
  if (section === 'behaviour') {
    const blink = body.blink_s;
    if (blink === undefined) errors.push(`${where}.behaviour.blink_s: missing`);
    else if (!Array.isArray(blink) || blink.length !== 2 || !blink.every(isNum)) errors.push(`${where}.behaviour.blink_s: must be [min, max] in seconds`);
    else {
      const [lo, hi] = blink as number[];
      if (!(BLINK_MIN_S <= lo && lo <= hi && hi <= BLINK_MAX_S)) errors.push(`${where}.behaviour.blink_s: [${lo}, ${hi}] must satisfy ${BLINK_MIN_S} <= min <= max <= ${BLINK_MAX_S}`);
    }
  }
  return errors;
}

/** Every problem in a parsed spec, as readable strings. Empty means valid. */
export function validateSpec(raw: unknown): string[] {
  if (!isDict(raw)) return ['spec must be a table'];
  const table = raw.expressions;
  if (!isDict(table)) return ['missing [expressions] table'];
  const errors: string[] = [];
  for (const name of EXPRESSIONS) if (!(name in table)) errors.push(`missing expression: ${name}`);
  for (const name of Object.keys(table)) if (!(EXPRESSIONS as readonly string[]).includes(name)) errors.push(`unknown expression: ${name}`);
  for (const name of EXPRESSIONS) {
    const body = table[name];
    if (body === undefined) continue;
    const where = `expressions.${name}`;
    if (!isDict(body)) {
      errors.push(`${where}: must be a table`);
      continue;
    }
    for (const key of Object.keys(body)) if (key !== 'caption' && !(SECTIONS as readonly string[]).includes(key)) errors.push(`${where}: unknown key '${key}'`);
    if (body.caption !== undefined && typeof body.caption !== 'string') errors.push(`${where}.caption: must be a string`);
    for (const section of SECTIONS) {
      const sub = body[section];
      if (!isDict(sub)) errors.push(`${where}.${section}: missing table`);
      else errors.push(...checkSection(where, section, sub));
    }
  }
  return errors;
}

export class SpecError extends Error {
  constructor(readonly errors: string[]) {
    super(errors.join('; '));
    this.name = 'SpecError';
  }
}

function opt(body: Dict, section: string, field: string): number {
  const v = body[field];
  return isNum(v) ? v : (OPTIONAL[section]?.[field] ?? 0);
}

function build(name: string, body: Dict): Expression {
  const e = body.eyes as Dict;
  const b = body.brows as Dict;
  const m = body.mouth as Dict;
  const c = body.colour as Dict;
  const h = body.behaviour as Dict;
  const blink = h.blink_s as number[];
  return {
    name,
    caption: typeof body.caption === 'string' ? body.caption : '',
    eyes: {
      openness: e.openness as number,
      shape: e.shape as string,
      pupil_size: e.pupil_size as number,
      pupil_x: e.pupil_x as number,
      pupil_y: e.pupil_y as number,
      lid_angle: e.lid_angle as number,
      lower_lid: opt(e, 'eyes', 'lower_lid'),
      offset_x: opt(e, 'eyes', 'offset_x'),
      offset_y: opt(e, 'eyes', 'offset_y'),
    },
    brows: {
      height: b.height as number,
      angle: b.angle as number,
      offset_y_left: opt(b, 'brows', 'offset_y_left'),
      offset_y_right: opt(b, 'brows', 'offset_y_right'),
    },
    mouth: {
      curve: m.curve as number,
      openness: m.openness as number,
      offset_x: opt(m, 'mouth', 'offset_x'),
      offset_y: opt(m, 'mouth', 'offset_y'),
    },
    colour: { hue: c.hue as number, saturation: c.saturation as number, mode: c.mode as Mode },
    behaviour: {
      blink_s: [blink[0], blink[1]],
      gaze: h.gaze as string,
      micro_motion: h.micro_motion as number,
      float: opt(h, 'behaviour', 'float'),
    },
  };
}

/** Validate a parsed `expressions.json` and build the typed spec. Throws SpecError. */
export function parseSpec(raw: unknown): FaceSpec {
  const errors = validateSpec(raw);
  if (errors.length) throw new SpecError(errors);
  const table = (raw as Dict).expressions as Record<string, Dict>;
  const out: Record<string, Expression> = {};
  for (const name of EXPRESSIONS) out[name] = build(name, table[name]);
  return out;
}

export function isExpressionName(name: unknown, spec: FaceSpec): name is ExpressionName {
  return typeof name === 'string' && Object.prototype.hasOwnProperty.call(spec, name);
}
