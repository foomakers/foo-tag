import { DARK, LIGHT, type Palette } from '@learnn/brand/colors'
import type { presets } from 'fumadocs-ui/tailwind-plugin'

type Theme = (typeof presets)['default']['light']

// Fumadocs reads colors as "H S% L%" triplets (hsl(var(--fd-x) / alpha)); derive them from the brand palette.
const hsl = (hex: string): string => {
  const n = parseInt(hex.slice(1), 16)
  const [r, g, b] = [n >> 16, (n >> 8) & 255, n & 255].map(v => v / 255)
  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  const d = max - min
  const l = (max + min) / 2
  const s = d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1))
  const h =
    d === 0
      ? 0
      : 60 * (max === r ? ((g - b) / d + 6) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4)
  const f = (v: number): number => +v.toFixed(4)
  return `${f(h)} ${f(s * 100)}% ${f(l * 100)}%`
}

const theme = (p: Palette): Theme => ({
  background: hsl(p.bg),
  foreground: hsl(p.text),
  muted: hsl(p.border),
  'muted-foreground': hsl(p.muted),
  popover: hsl(p.bg),
  'popover-foreground': hsl(p.text),
  card: hsl(p.bg),
  'card-foreground': hsl(p.text),
  border: hsl(p.border),
  primary: hsl(p.primary),
  'primary-foreground': hsl(p.primaryFg),
  secondary: hsl(p.border),
  'secondary-foreground': hsl(p.text),
  accent: hsl(p.border),
  'accent-foreground': hsl(p.text),
  ring: hsl(p.primary),
})

export const fumadocsBrandPreset = { light: theme(LIGHT), dark: theme(DARK) }
