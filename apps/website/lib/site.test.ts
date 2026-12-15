import { afterEach, describe, it, expect, vi } from 'vitest'

const load = async (env: string | undefined) => {
  vi.resetModules()
  vi.stubEnv('NEXT_PUBLIC_SITE_URL', env)
  return (await import('./site')).SITE_URL
}

describe('SITE_URL', () => {
  afterEach(() => vi.unstubAllEnvs())

  it('defaults to the Cloudflare Pages domain', async () => {
    expect(await load(undefined)).toBe('https://learnn-tag.pages.dev')
  })

  it('empty NEXT_PUBLIC_SITE_URL falls back to default', async () => {
    expect(await load('')).toBe(await load(undefined))
    expect(await load('')).toMatch(/^https:\/\//)
  })

  it('honours NEXT_PUBLIC_SITE_URL override', async () => {
    expect(await load('https://example.org')).toBe('https://example.org')
  })
})
