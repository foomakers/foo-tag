import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

export const DOCS = join(__dirname, '..', '..', 'content', 'docs')
export const TRANSLATIONS = join(__dirname, '..', '..', 'content', 'translations')
export const REPO = join(__dirname, '..', '..', '..', '..')

export const mdxFiles = (dir: string = DOCS): string[] =>
  readdirSync(dir).flatMap(n => {
    const p = join(dir, n)
    return statSync(p).isDirectory() ? mdxFiles(p) : n.endsWith('.mdx') ? [p] : []
  })

/** content/docs file → site URL (`index` collapses onto its folder) */
export const pageUrl = (file: string): string => {
  const slug = relative(DOCS, file)
    .replace(/\.mdx$/, '')
    .replace(/(^|\/)index$/, '')
  return `/docs${slug ? `/${slug}` : ''}`
}

export const docUrls = (): Set<string> => new Set(mdxFiles().map(pageUrl))

export const frontmatter = (file: string): { title: string; description: string } => {
  const text = readFileSync(file, 'utf8')
  const field = (k: string): string =>
    new RegExp(`^${k}: (.*)$`, 'm').exec(text.split('\n---')[0] ?? '')?.[1] ?? ''
  return { title: field('title'), description: field('description') }
}

export const hasMeta = (dir: string): boolean => existsSync(join(dir, 'meta.json'))
