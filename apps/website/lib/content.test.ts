import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { DOCS, frontmatter, mdxFiles } from './contracts/docs-tree'

const metaDirs = (dir: string): string[] =>
  readdirSync(dir)
    .filter(n => statSync(join(dir, n)).isDirectory())
    .flatMap(n => metaDirs(join(dir, n)))
    .concat(existsSync(join(dir, 'meta.json')) ? [dir] : [])

describe('docs content tree', () => {
  it.each(metaDirs(DOCS))('every meta.json page exists in %s', dir => {
    const { pages } = JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8')) as {
      pages: string[]
    }
    for (const p of pages.filter(p => !p.startsWith('---'))) {
      expect(existsSync(join(dir, `${p}.mdx`)) || existsSync(join(dir, p)), `${dir}/${p}`).toBe(
        true,
      )
    }
  })

  it.each(mdxFiles())('%s has a title and a description', file => {
    const { title, description } = frontmatter(file)
    expect(title.length).toBeGreaterThan(0)
    expect(description.length).toBeGreaterThan(10)
  })
})
