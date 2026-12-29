import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect } from 'vitest'
import * as brand from './index'

const root = process.cwd()
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
  name: string
  private: boolean
  exports: Record<string, string | { types: string; import: string }>
}

describe('@learnn/brand package', () => {
  it('is a private workspace package', () => {
    expect(pkg.name).toBe('@learnn/brand')
    expect(pkg.private).toBe(true)
  })

  it('exposes ., ./colors, ./fonts.css, ./tokens.css and ./tailwind-preset pointing to existing files', () => {
    expect(Object.keys(pkg.exports).sort()).toEqual([
      '.',
      './colors',
      './fonts.css',
      './tailwind-preset',
      './tokens.css',
    ])
    const targets = [
      (pkg.exports['.'] as { import: string }).import,
      pkg.exports['./colors'] as string,
      pkg.exports['./fonts.css'] as string,
      pkg.exports['./tokens.css'] as string,
      pkg.exports['./tailwind-preset'] as string,
    ]
    for (const t of targets) expect(existsSync(join(root, t))).toBe(true)
  })
})

describe('@learnn/brand exports', () => {
  it('exports palette and typography tokens', () => {
    expect(brand.LIGHT.primary).toBeDefined()
    expect(brand.DARK.primary).toBeDefined()
    expect(brand.FONT_SANS).toBeDefined()
    expect(brand.FONT_MONO).toBeDefined()
  })

  it('exports Tailwind preset', () => {
    expect(typeof brand.brandPreset).toBe('object')
  })

  it('exports all components', () => {
    expect(brand.Card).toBeDefined()
    expect(brand.Button).toBeDefined()
    expect(brand.Callout).toBeDefined()
    expect(brand.ThemeToggle).toBeDefined()
    expect(brand.GitHubIcon).toBeDefined()
    expect(brand.Logo).toBeDefined()
  })
})
