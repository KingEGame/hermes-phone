/** Design tokens — theme-invariant values */
export const spacing = {
  xxs: 4,
  xs: 8,
  sm: 12,
  md: 16,
  lg: 24,
  xl: 32,
  xxl: 48,
  xxxl: 64,
} as const;

export const radii = {
  sm: 10,
  md: 16,
  lg: 24,
  pill: 999,
} as const;

export const type = {
  title: 28,
  sub: 20,
  section: 13,
  body: 16,
  meta: 13,
  chip: 13,
} as const;

export const weight = { regular: '400', semibold: '600' } as const;

export const lineHeight = { meta: 18, body: 22, sub: 26 } as const;