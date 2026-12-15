import { createFromSource } from 'fumadocs-core/search/server'
import { describe, expect, it } from 'vitest'
import { source } from './source'

describe('docs source (real lib/source.ts)', () => {
  it('groups the pages into the documented sections', () => {
    const folders = source.pageTree.children.filter(n => n.type === 'folder').map(n => n.name)
    expect(folders).toEqual(['Getting started', 'Concepts', 'Operations', 'Reference'])
  })

  it('serves every section page', () => {
    const urls = source.getPages().map(p => p.url)
    for (const u of [
      '/docs',
      '/docs/getting-started/slack',
      '/docs/concepts/security',
      '/docs/operations/deploy',
      '/docs/reference/decisions',
    ])
      expect(urls).toContain(u)
  })

  it('search index finds the security model', async () => {
    const hits = await createFromSource(source).search('credential proxy')
    expect(hits.some(h => h.url.startsWith('/docs/concepts/security'))).toBe(true)
  })
})
