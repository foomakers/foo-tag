import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect } from 'vitest'
import * as typography from './typography'

const css = readFileSync(join(process.cwd(), 'src/tokens/tokens.css'), 'utf8')

describe('Brand typography', () => {
  it('exports font stacks with fallbacks', () => {
    expect(typography.FONT_SANS).toContain('Manrope')
    expect(typography.FONT_SANS).toContain('system-ui')
    expect(typography.FONT_SANS).toContain('sans-serif')
    expect(typography.FONT_MONO).toContain('IBM Plex Mono')
    expect(typography.FONT_MONO).toContain('monospace')
  })

  it('exports CSS variable names', () => {
    expect(typography.TYPOGRAPHY_CSS_VAR_NAMES.fontSans).toBe('font-sans')
    expect(typography.TYPOGRAPHY_CSS_VAR_NAMES.fontMono).toBe('font-mono')
  })

  it('tokens.css declares the same font stacks', () => {
    expect(css).toContain(`--font-sans: ${typography.FONT_SANS};`)
    expect(css).toContain(`--font-mono: ${typography.FONT_MONO};`)
  })
})
