import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect, vi } from 'vitest'

const site = process.cwd()
const pub = join(site, 'public')
const script = join(site, 'scripts/generate-favicons.sh')
const brandPub = join(site, '../../packages/brand/public')

const png = (f: string): { w: number; h: number } => {
  const b = readFileSync(join(pub, f))
  expect(b.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a')
  expect(b.subarray(12, 16).toString('ascii')).toBe('IHDR')
  return { w: b.readUInt32BE(16), h: b.readUInt32BE(20) }
}

describe('website brand asset set', () => {
  it.each([
    ['apple-touch-icon.png', 180],
    ['icon-192.png', 192],
    ['icon-512.png', 512],
  ])('%s is a %ipx square PNG', (f, n) => {
    expect(png(f)).toEqual({ w: n, h: n })
  })

  it('social-preview.png is 1200x630', () => {
    expect(png('social-preview.png')).toEqual({ w: 1200, h: 630 })
  })

  it('favicon.ico is an ICO with 16, 32 and 48px images', () => {
    const b = readFileSync(join(pub, 'favicon.ico'))
    expect([b.readUInt16LE(0), b.readUInt16LE(2)]).toEqual([0, 1])
    const count = b.readUInt16LE(4)
    const sizes = Array.from({ length: count }, (_, i) => b[6 + i * 16] || 256).sort(
      (a, c) => a - c,
    )
    expect(sizes).toEqual([16, 32, 48])
  })

  it('favicon.svg is the brand favicon, byte for byte', () => {
    expect(readFileSync(join(pub, 'favicon.svg'), 'utf8')).toBe(
      readFileSync(join(brandPub, 'favicon.svg'), 'utf8'),
    )
  })

  it('site.webmanifest lists the 192 and 512 icons', () => {
    const m = JSON.parse(readFileSync(join(pub, 'site.webmanifest'), 'utf8')) as {
      name: string
      icons: { src: string; sizes: string; type: string }[]
    }
    expect(m.name).toBe('LearnnTag')
    expect(m.icons.map(i => [i.src, i.sizes, i.type])).toEqual([
      ['/icon-192.png', '192x192', 'image/png'],
      ['/icon-512.png', '512x512', 'image/png'],
    ])
    for (const i of m.icons) expect(existsSync(join(pub, i.src))).toBe(true)
  })

  it('PNG/ICO are non-trivial generated files', () => {
    for (const f of ['icon-192.png', 'icon-512.png', 'social-preview.png', 'favicon.ico'])
      expect(statSync(join(pub, f)).size).toBeGreaterThan(200)
  })
})

describe('README logo (AC-5)', () => {
  const readme = readFileSync(join(site, '../../README.md'), 'utf8')
  const refs = [...readme.matchAll(/(?:src|srcset)="([^"]*logo[^"]*)"/g)].map(m => m[1] ?? '')

  it('references existing separate light and dark logos via <picture>', () => {
    expect(readme).toMatch(/<picture>[\s\S]*prefers-color-scheme: dark[\s\S]*<\/picture>/)
    expect(refs.some(r => r.endsWith('logo-full-light.svg'))).toBe(true)
    expect(refs.some(r => r.endsWith('logo-full-dark.svg'))).toBe(true)
    for (const r of refs) expect(existsSync(join(site, '../..', r))).toBe(true)
  })
})

describe('layout metadata', () => {
  it('sets an absolute metadataBase so og:image is not localhost', async () => {
    vi.resetModules()
    vi.stubEnv('NEXT_PUBLIC_SITE_URL', undefined)
    const { SITE_URL } = await import('@/lib/site')
    vi.unstubAllEnvs()
    expect(SITE_URL).toMatch(/^https:\/\//)
    expect(readFileSync(join(site, 'app/layout.tsx'), 'utf8')).toMatch(
      /metadataBase:\s*new URL\(SITE_URL\)/,
    )
  })

  it('links every generated asset it serves', () => {
    const src = readFileSync(join(site, 'app/layout.tsx'), 'utf8')
    for (const f of [
      '/favicon.svg',
      '/favicon.ico',
      '/apple-touch-icon.png',
      '/site.webmanifest',
      '/social-preview.png',
    ]) {
      expect(src).toContain(f)
      expect(existsSync(join(pub, f))).toBe(true)
    }
  })
})

describe('generate-favicons.sh', () => {
  it('fails with a clear error and leaves assets untouched when no renderer is installed', () => {
    const before = readFileSync(join(pub, 'icon-512.png'))
    const r = spawnSync('/bin/sh', [script], {
      encoding: 'utf8',
      env: { PATH: '/nonexistent', NODE_ENV: 'test' },
    })
    expect(r.status).toBe(1)
    expect(r.stderr).toMatch(/ImageMagick.*not found/)
    expect(readFileSync(join(pub, 'icon-512.png')).equals(before)).toBe(true)
  })

  it('is valid shell', () => {
    expect(() => execFileSync('/bin/sh', ['-n', script])).not.toThrow()
  })
})
