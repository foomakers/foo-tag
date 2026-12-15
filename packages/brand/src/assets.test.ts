import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect } from 'vitest'

const dir = join(process.cwd(), 'public')
const FILES = [
  'favicon.svg',
  'logo-navbar.svg',
  'logo-full.svg',
  'logo-full-light.svg',
  'logo-full-dark.svg',
  'og-template.svg',
] as const
const read = (f: string): string => readFileSync(join(dir, f), 'utf8')

const repo = join(process.cwd(), '../..')

describe('logo docs', () => {
  it('README header shows the logo', () => {
    const readme = readFileSync(join(repo, 'README.md'), 'utf8')
    const pic =
      /<picture>([\s\S]*?)<\/picture>/.exec(readme.split('\n').slice(0, 12).join('\n'))?.[1] ?? ''
    expect(
      /<source [^>]*media="\(prefers-color-scheme: dark\)"[^>]*srcset="([^"]+)"/.exec(pic)?.[1],
    ).toBe('packages/brand/public/logo-full-dark.svg')
    expect(/<img [^>]*src="([^"]+)"[^>]*alt="LearnnTag"/.exec(pic)?.[1]).toBe(
      'packages/brand/public/logo-full-light.svg',
    )
  })

  it("BRAND.md documents construction, variants, minimum sizes, clear space and don'ts", () => {
    const md = readFileSync(join(process.cwd(), 'BRAND.md'), 'utf8')
    const logo = md.slice(md.indexOf('## Logo'))
    expect(md).toContain('## Logo')
    for (const h of ['Construction', 'Variants', 'Minimum size', 'Clear space', "Don'ts"])
      expect(logo).toContain(`### ${h}`)
    for (const v of ['favicon', 'navbar', 'full']) expect(logo).toContain(v)
  })

  it('brand ADL carries the logo rationale', () => {
    const adl = readFileSync(
      join(repo, '.pair/adoption/decision-log/2026-12-15-website-and-brand-identity.md'),
      'utf8',
    )
    expect(adl).toMatch(/## Logo/)
    expect(adl).toMatch(/Cloudflare Pages/)
  })
})

describe('brand SVG assets', () => {
  it('public holds exactly the logo SVGs', () => {
    expect(readdirSync(dir).sort()).toEqual([...FILES].sort())
  })

  describe.each(FILES)('%s', f => {
    it('is a well-formed SVG with a viewBox', () => {
      const svg = read(f)
      expect(svg).toMatch(/^<svg\b[^>]*xmlns="http:\/\/www\.w3\.org\/2000\/svg"/)
      expect(svg.trimEnd()).toMatch(/<\/svg>$/)
      expect(svg).toMatch(/viewBox="0 0 \d+ \d+"/)
    })

    it('embeds no raster and no script', () => {
      const svg = read(f)
      expect(svg).not.toMatch(/<image\b|data:image|<script\b|<foreignObject\b/i)
    })

    it('has a title for assistive tech', () => {
      expect(read(f)).toMatch(/<title>LearnnTag<\/title>/)
    })
  })

  it('fixed light/dark logos have no media query and a >=3:1 wordmark on their background', () => {
    const lum = (h: string): number => {
      const c = [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16) / 255)
      const [r = 0, g = 0, b = 0] = c.map(v =>
        v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4,
      )
      return 0.2126 * r + 0.7152 * g + 0.0722 * b
    }
    const ratio = (a: string, b: string): number => {
      const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p)
      return ((x ?? 0) + 0.05) / ((y ?? 0) + 0.05)
    }
    for (const [f, bg] of [
      ['logo-full-light.svg', '#FFFFFF'],
      ['logo-full-dark.svg', '#0D1117'],
    ] as const) {
      const svg = read(f)
      expect(svg).not.toContain('prefers-color-scheme')
      const fill = /\.t\{fill:(#[0-9A-Fa-f]{6})/.exec(svg)?.[1] ?? ''
      expect(ratio(fill, bg)).toBeGreaterThanOrEqual(3)
    }
  })

  it('og template is 1200x630', () => {
    expect(read('og-template.svg')).toContain('viewBox="0 0 1200 630"')
  })

  it('favicon mark is a single shape (one path) with a dark-mode color', () => {
    const svg = read('favicon.svg')
    expect(svg.match(/<path\b/g)).toHaveLength(1)
    expect(svg).toContain('prefers-color-scheme: dark')
  })

  it('wordmark reads LearnnTag with Tag in the primary color', () => {
    for (const f of ['logo-navbar.svg', 'logo-full.svg', 'og-template.svg']) {
      const texts = [...read(f).matchAll(/<text\b[^>]*>([\s\S]*?)<\/text>/g)].map(m =>
        (m[1] ?? '').replace(/<[^>]+>/g, ''),
      )
      expect(texts).toContain('LearnnTag')
      expect(read(f)).toMatch(/<tspan [^>]*>Tag<\/tspan>/)
    }
  })
})
