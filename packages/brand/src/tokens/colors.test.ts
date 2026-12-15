import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect } from 'vitest'
import { DARK, LIGHT, PALETTE_KEYS, cssVar, type Palette } from './colors'
import brandPreset from '../tailwind-preset'

const css = readFileSync(join(process.cwd(), 'src/tokens/tokens.css'), 'utf8')

const block = (selector: string): string => {
  const m = css.match(new RegExp(`^${selector.replace('.', '\\.')}\\s*\\{([^}]*)\\}`, 'm'))
  if (!m?.[1]) throw new Error(`no ${selector} block`)
  return m[1]
}

const luminance = (hex: string): number => {
  const [r, g, b] = [1, 3, 5].map(i => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  }) as [number, number, number]
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

const contrast = (a: string, b: string): number => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number]
  return (hi + 0.05) / (lo + 0.05)
}

describe('palette tokens', () => {
  it.each([
    ['light', LIGHT],
    ['dark', DARK],
  ] as [string, Palette][])('%s defines primary, secondary, bg, text, muted, border', (_, p) => {
    for (const key of ['primary', 'secondary', 'bg', 'text', 'muted', 'border'] as const) {
      expect(p[key]).toMatch(/^#[0-9A-F]{6}$/)
    }
  })

  it('does not reuse the pair (blue, teal) or gilberto (amber, indigo) primaries', () => {
    const all = [...Object.values(LIGHT), ...Object.values(DARK)].map(v => v.toUpperCase())
    for (const c of ['#0062FF', '#00D1FF', '#B45309', '#FBBF24', '#3730A3', '#A5B4FC'])
      expect(all).not.toContain(c)
  })
})

describe('tokens.css', () => {
  it.each([
    [':root', LIGHT],
    ['.dark', DARK],
  ] as [string, Palette][])('%s defines every --tag-* variable matching colors.ts', (sel, p) => {
    const body = block(sel)
    for (const key of PALETTE_KEYS) {
      expect(body.toLowerCase()).toContain(`${cssVar(key)}: ${p[key].toLowerCase()};`)
    }
  })

  it('has no pair or gilberto variables', () => {
    expect(css).not.toMatch(/--pair-|--gilberto-|#0062ff|#00d1ff/i)
  })
})

describe('WCAG AA contrast', () => {
  const textPairs: [keyof Palette, keyof Palette][] = [
    ['text', 'bg'],
    ['muted', 'bg'],
    ['text', 'border'],
    ['primaryFg', 'primary'],
    ['secondaryFg', 'secondary'],
  ]
  const uiPairs: [keyof Palette, keyof Palette][] = [
    ['primary', 'bg'],
    ['secondary', 'bg'],
  ]

  describe.each([
    ['light', LIGHT],
    ['dark', DARK],
  ] as [string, Palette][])('%s', (_, p) => {
    it.each(textPairs)('%s on %s >= 4.5:1', (fg, bg) => {
      expect(contrast(p[fg], p[bg])).toBeGreaterThanOrEqual(4.5)
    })
    it.each(uiPairs)('%s on %s >= 3:1', (fg, bg) => {
      expect(contrast(p[fg], p[bg])).toBeGreaterThanOrEqual(3)
    })
  })

  it('contrast helper is correct (black on white = 21)', () => {
    expect(contrast('#000000', '#FFFFFF')).toBeCloseTo(21, 5)
  })
})

describe('tailwind preset', () => {
  it('maps every palette key to its CSS variable', () => {
    const colors = brandPreset.theme?.extend?.colors as Record<string, string>
    for (const key of PALETTE_KEYS) {
      const name = cssVar(key)
      expect(colors[name.slice(2)]).toBe(`var(${name})`)
    }
  })
})
