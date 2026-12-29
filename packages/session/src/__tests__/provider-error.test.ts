import { inspect } from 'node:util'
import { describe, expect, it } from 'vitest'
import { providerError } from '../providers/provider-error.js'

const key = 'key-secret-1'

describe('providerError', () => {
  it('names the provider, keeps the message, drops the key, any sk- token and the cause', () => {
    const cause = new Error(`cause ${key}`)
    const error = providerError('openai', new Error(`HTTP 401: ${key} sk-other-2`, { cause }), key)
    expect(error.message).toBe('openai request failed: HTTP 401: [redacted] [redacted]')
    expect(inspect(error)).not.toMatch(/key-secret-1|sk-other-2/)
  })

  it('accepts a non-error value and cuts a long message', () => {
    expect(providerError('openrouter', 'x'.repeat(500), key).message).toBe(
      `openrouter request failed: ${'x'.repeat(200)}`,
    )
  })
})
