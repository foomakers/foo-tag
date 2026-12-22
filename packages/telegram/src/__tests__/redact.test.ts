import { describe, expect, it } from 'vitest'
import { redactToken } from '../redact.js'

const token = '123456:ABC-def_GHI'

describe('redactToken', () => {
  it('removes the token and any bot URL credential', () => {
    const text = `GET https://api.telegram.org/bot${token}/getUpdates failed; token ${token}`
    const out = redactToken(text, token)
    expect(out).not.toContain(token)
    expect(out).not.toContain('ABC-def')
    expect(out).toContain('/bot<redacted>/getUpdates')
  })

  it('redacts a different bot credential shape even without the known token', () => {
    expect(redactToken('/bot999:zzz_Z-9/sendMessage', token)).toBe('/bot<redacted>/sendMessage')
  })
})
