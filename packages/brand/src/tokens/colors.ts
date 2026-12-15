// Brand palette: Learnn violet primary + signal green secondary, cool neutrals.
// Source of truth for tokens.css and the Tailwind preset (kept in sync by tests).

export const PALETTE_KEYS = [
  'primary',
  'primaryFg',
  'secondary',
  'secondaryFg',
  'bg',
  'text',
  'muted',
  'border',
] as const

export type PaletteKey = (typeof PALETTE_KEYS)[number]
export type Palette = Record<PaletteKey, string>

export const LIGHT: Palette = {
  primary: '#6D28D9',
  primaryFg: '#FFFFFF',
  secondary: '#047857',
  secondaryFg: '#FFFFFF',
  bg: '#FAFAFC',
  text: '#16131F',
  muted: '#5B5670',
  border: '#E4E1EE',
}

export const DARK: Palette = {
  primary: '#C4B5FD',
  primaryFg: '#16131F',
  secondary: '#6EE7B7',
  secondaryFg: '#022C22',
  bg: '#121019',
  text: '#F4F2FA',
  muted: '#A9A3BC',
  border: '#2F2A3D',
}

/** kebab-case CSS variable name for a palette key, e.g. primaryFg -> --tag-primary-fg */
export const cssVar = (key: PaletteKey): string =>
  `--tag-${key.replace(/[A-Z]/g, c => `-${c.toLowerCase()}`)}`
