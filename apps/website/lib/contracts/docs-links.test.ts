import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { REPO, docUrls, mdxFiles } from './docs-tree'

const MD_LINK = /\]\((\/docs[^)\s]*)\)/g
const README_LINK = /\]\((apps\/website\/content\/docs\/[^)\s]*)\)/g

const normalize = (href: string): string => (href.split(/[#?]/)[0] ?? '').replace(/\/$/, '')

describe('internal docs links', () => {
  const urls = docUrls()

  it.each(mdxFiles())('every /docs link in %s resolves', file => {
    const text = readFileSync(file, 'utf8')
    for (const [, href = ''] of text.matchAll(MD_LINK))
      expect(urls.has(normalize(href)), `${href} in ${file}`).toBe(true)
  })

  it('README doc links point at existing files', () => {
    const text = readFileSync(join(REPO, 'README.md'), 'utf8')
    const files = new Set(mdxFiles().map(f => f.slice(REPO.length + 1)))
    for (const [, href = ''] of text.matchAll(README_LINK))
      expect(files.has(normalize(href)), href).toBe(true)
  })
})
