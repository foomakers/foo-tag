import { describe, expect, it } from 'vitest'
import { InMemorySecrets } from '../test-utils/index.js'
import {
  cachedSecrets,
  isGitHubAppRef,
  isSecretRef,
  keyHint,
  newKeySchema,
  SECRET_TTL_MS,
} from './secrets.js'

describe('new key', () => {
  it('is trimmed and hinted by its last 4 characters', () => {
    expect(newKeySchema.parse('  sk-test-12345678 \n')).toBe('sk-test-12345678')
    expect(keyHint('sk-test-12345678')).toBe('5678')
  })

  it.each([undefined, 7, '', 'short', 'two words here', 'newline\ninside-key', 'x'.repeat(4097)])(
    'refuses %j',
    value => expect(newKeySchema.safeParse(value).success).toBe(false),
  )
})

describe('secret reference', () => {
  it.each(['provider/openai:1', 'connector/my-crm:12'])('accepts %s', ref =>
    expect(isSecretRef(ref)).toBe(true),
  )

  it.each([
    'provider/openai',
    'OPENAI_API_KEY',
    'sk-test-12345678',
    'other/x:1',
    'provider/../x:1',
  ])('refuses %s', ref => expect(isSecretRef(ref)).toBe(false))
})

describe('GitHub App key reference', () => {
  it('is its own kind, so no provider or Connector can name it', () => {
    expect(isGitHubAppRef('github-app/0f3c:1')).toBe(true)
    expect(isSecretRef('github-app/0f3c:1')).toBe(false)
  })

  it.each(['github-app/0f3c', 'github-app/../env:1', 'provider/openai:1', 'github-app/A:1'])(
    'refuses %s',
    ref => expect(isGitHubAppRef(ref)).toBe(false),
  )
})

describe('secrets port', () => {
  it('gives each put a new reference and keeps the previous key readable', async () => {
    const secrets = new InMemorySecrets()
    const first = await secrets.put('provider/openai', 'key-one')
    const second = await secrets.put('provider/openai', 'key-two')
    expect(second).not.toBe(first)
    expect([first, second].every(isSecretRef)).toBe(true)
    expect(await secrets.get(first)).toBe('key-one')
    expect(await secrets.get(second)).toBe('key-two')
    expect(await secrets.get('provider/anthropic:1')).toBeUndefined()
  })

  it('keeps the previous key when a put fails', async () => {
    const secrets = new InMemorySecrets()
    const ref = await secrets.put('provider/openai', 'key-one')
    secrets.failing = true
    await expect(secrets.put('provider/openai', 'key-two')).rejects.toThrow()
    secrets.failing = false
    expect(await secrets.get(ref)).toBe('key-one')
  })
})

describe('cached reads', () => {
  it('asks the source again after 60 seconds', async () => {
    let now = 0
    const reads: string[] = []
    const source = { get: async (ref: string) => (reads.push(ref), `v${reads.length}`) }
    const cached = cachedSecrets(source, () => now)
    expect(SECRET_TTL_MS).toBeLessThanOrEqual(60_000)
    expect(await cached.get('provider/openai:1')).toBe('v1')
    now = SECRET_TTL_MS - 1
    expect(await cached.get('provider/openai:1')).toBe('v1')
    expect(await cached.get('provider/openai:2')).toBe('v2')
    now = SECRET_TTL_MS
    expect(await cached.get('provider/openai:1')).toBe('v3')
  })

  it('caches neither a missing key nor a failure', async () => {
    const answers = [undefined, new Error('throttled'), 'key-one']
    const cached = cachedSecrets({
      get: async () => {
        const answer = answers.shift()
        if (answer instanceof Error) throw answer
        return answer
      },
    })
    expect(await cached.get('provider/openai:1')).toBeUndefined()
    await expect(cached.get('provider/openai:1')).rejects.toThrow('throttled')
    expect(await cached.get('provider/openai:1')).toBe('key-one')
  })
})
