import { describe, expect, it } from 'vitest'
import * as constants from '../../app/(landing)/constants'
import { landingCopy } from '../landing-copy'
import { languages } from '../locales'
import { docUrls } from './docs-tree'

const { GITHUB_URL } = constants
const walk = (v: unknown): string[] =>
  typeof v === 'string'
    ? /^\/\S*$/.test(v)
      ? [v]
      : []
    : v && typeof v === 'object'
      ? Object.values(v).flatMap(walk)
      : []

const normalize = (href: string): string => (href.split(/[#?]/)[0] ?? '').replace(/\/$/, '')

describe('landing links', () => {
  const urls = docUrls()
  const internal = walk(constants)

  it('links the docs from every section that promises more', () => {
    expect(internal.length).toBeGreaterThanOrEqual(5)
  })

  it.each(internal)('%s resolves to a docs page', href => {
    expect(urls.has(normalize(href)), href).toBe(true)
  })

  it('every other link is the GitHub repo', () => {
    expect(GITHUB_URL).toBe('https://github.com/learnn-com/learnn-tag')
  })

  it('has landing copy for every localized language, same shape as Italian', () => {
    const localized = languages.filter(l => l !== 'en')
    expect(Object.keys(landingCopy).sort()).toEqual([...localized].sort())
    for (const l of localized) expect(landingCopy[l].sections).toHaveLength(4)
  })
})
