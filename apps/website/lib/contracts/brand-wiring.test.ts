import { DARK, LIGHT, type Palette } from '@learnn/brand/colors'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import tailwindConfig from '../../tailwind.config'
import { fumadocsBrandPreset } from '../fumadocs-theme'

const site = process.cwd()
const read = (f: string): string => readFileSync(join(site, f), 'utf8')

const hslToHex = (triplet: string): string => {
  const [h, s, l] = triplet.split(' ').map(parseFloat)
  const a = (s / 100) * Math.min(l / 100, 1 - l / 100)
  const f = (n: number): string => {
    const k = (n + h / 30) % 12
    const c = l / 100 - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))
    return Math.round(255 * c)
      .toString(16)
      .padStart(2, '0')
  }
  return `#${f(0)}${f(8)}${f(4)}`.toUpperCase()
}

const files = (dir: string): string[] =>
  readdirSync(dir).flatMap(n => {
    const p = join(dir, n)
    return statSync(p).isDirectory() ? files(p) : [p]
  })

describe('brand wiring', () => {
  it('depends on @learnn/brand through the workspace', () => {
    expect(JSON.parse(read('package.json')).dependencies['@learnn/brand']).toBe('workspace:*')
  })

  it('Tailwind uses the brand preset and scans brand sources', () => {
    const colors = JSON.stringify(tailwindConfig.presets)
    expect(colors).toContain('tag-primary')
    expect(tailwindConfig.content).toContain('../../packages/brand/src/**/*.{ts,tsx}')
  })

  it('global.css imports the brand tokens', () => {
    expect(read('app/global.css')).toMatch(/@import ['"]@learnn\/brand\/tokens\.css['"]/)
  })

  it('brand tokens resolve from the workspace package', () => {
    expect(existsSync(join(site, 'node_modules/@learnn/brand/src/tokens/tokens.css'))).toBe(true)
  })

  it.each([
    ['light', LIGHT, fumadocsBrandPreset.light],
    ['dark', DARK, fumadocsBrandPreset.dark],
  ] as [string, Palette, Record<string, string>][])(
    'maps Fumadocs %s colors to the palette',
    (_m, p, fd) => {
      const hex = (k: string): string => hslToHex(fd[k])
      expect(hex('background')).toBe(p.bg.toUpperCase())
      expect(hex('foreground')).toBe(p.text.toUpperCase())
      expect(hex('primary')).toBe(p.primary.toUpperCase())
      expect(hex('primary-foreground')).toBe(p.primaryFg.toUpperCase())
      expect(hex('border')).toBe(p.border.toUpperCase())
      expect(hex('card')).toBe(p.bg.toUpperCase())
      expect(hex('muted-foreground')).toBe(p.muted.toUpperCase())
      expect(hex('muted')).toBe(p.border.toUpperCase())
    },
  )

  it('brand sans and mono families lead the font stacks', () => {
    const fonts = JSON.stringify(tailwindConfig.theme.extend.fontFamily)
    expect(fonts).toContain('Manrope')
    expect(fonts).toContain('IBM Plex Mono')
  })

  it('has no ad-hoc colors in app code', () => {
    const color = /#[0-9a-f]{3,8}\b|\b(?:rgb|hsl)a?\(/i
    const offenders = [...files(join(site, 'app')), join(site, 'tailwind.config.ts')]
      .filter(f => /\.(tsx?|css)$/.test(f) && !/\.test\./.test(f))
      .filter(f => color.test(readFileSync(f, 'utf8')))
    expect(offenders).toEqual([])
  })
})
