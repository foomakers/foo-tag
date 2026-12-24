import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const src = join(process.cwd(), 'src')
const files = readdirSync(src, { recursive: true, encoding: 'utf8' }).filter(
  f => /\.(tsx?|css)$/.test(f) && !/\.test\./.test(f),
)

describe('console source (AC5)', () => {
  it.each([
    ['colour literals', /#[0-9a-f]{3,8}\b|\b(rgb|hsl|oklch)a?\(/i],
    ['inline styles', /\bstyle=/],
    ['arbitrary Tailwind values', /\b[a-z-]+-\[[^\]]+\]/],
    [
      'palette classes outside the brand',
      /\b(bg|text|border|ring|from|to|fill|stroke)-(white|black|[a-z]+-\d{2,3})\b/,
    ],
    ['font declarations', /font-family|@font-face|fontFamily/],
  ])('has no %s', (_, pattern) => {
    expect(files).toContain('App.tsx')
    for (const f of files) expect(readFileSync(join(src, f), 'utf8'), f).not.toMatch(pattern)
  })
})
