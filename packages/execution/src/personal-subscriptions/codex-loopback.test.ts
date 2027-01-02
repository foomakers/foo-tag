import { expect, it } from 'vitest'
import { codexLoopbackSignIn } from './codex-loopback.js'

const hostId = 'urn:uuid:2d5302b3-8a79-4bf4-b3fe-a21a63598b7b'

async function fakeBrowser(authorization: URL) {
  const url = new URL(authorization.searchParams.get('redirect_uri')!)
  expect(url.hostname).toBe('127.0.0.1')
  expect(url.port).not.toBe('')
  url.searchParams.set('state', 'foreign-state')
  url.searchParams.set('code', 'fixture-private-code')
  expect((await fetch(url)).status).toBe(400)
  url.searchParams.set('state', authorization.searchParams.get('state')!)
  url.searchParams.set('client_id', 'oaiapp_test')
  const response = await fetch(url)
  expect(response.status).toBe(400)
  expect(response.headers.get('cache-control')).toBe('no-store')
  expect(response.headers.get('referrer-policy')).toBe('no-referrer')
  await expect(response.text()).resolves.not.toContain('fixture-private-code')
}

it('listens only on local loopback, rejects foreign state and never exposes the callback query', async () => {
  const providerCalls: string[] = []
  let browser: Promise<void> | undefined
  const result = await codexLoopbackSignIn({
    hostId,
    openBrowser: authorization => (browser = fakeBrowser(authorization)),
    fetch: async url => {
      providerCalls.push(String(url))
      return new Response(null, { status: 403 })
    },
    signal: new AbortController().signal,
  })
  expect(browser).toBeDefined()
  await browser
  expect(result).toBeUndefined()
  expect(providerCalls).toEqual(['https://auth.openai.com/api/accounts/oauth/token'])
})

it('closes the listener when a private attempt is cancelled', async () => {
  const abort = new AbortController()
  let callback: string | null = null
  await expect(
    codexLoopbackSignIn({
      hostId,
      openBrowser: async authorization => {
        callback = authorization.searchParams.get('redirect_uri')
        abort.abort()
      },
      fetch: async () => {
        throw Error('an aborted attempt must not reach the provider')
      },
      signal: abort.signal,
    }),
  ).resolves.toBeUndefined()
  expect(callback).toBeTruthy()
  await expect(fetch(callback!)).rejects.toThrow()
})
