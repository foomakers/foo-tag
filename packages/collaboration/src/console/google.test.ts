import { describe, expect, it } from 'vitest'
import { googleOverFetch } from './google.js'

const jwt = (claims: object) =>
  ['h', Buffer.from(JSON.stringify(claims)).toString('base64url'), 's'].join('.')

function port(status: number, body: unknown) {
  const calls: { url: string; init: RequestInit | undefined }[] = []
  const google = googleOverFetch({
    googleClientId: 'client-1',
    googleClientSecret: 'secret-1',
    fetch: async (url, init) => {
      calls.push({ url: String(url), init })
      return new Response(JSON.stringify(body), { status })
    },
  })
  return { google, calls }
}
const request = { code: 'code-1', verifier: 'verifier-1', redirectUri: 'https://c.example/cb' }

describe('googleOverFetch', () => {
  it('exchanges the code with the verifier at the token endpoint and reads the claims', async () => {
    const { google, calls } = port(200, { id_token: jwt({ sub: 'g-1', name: 'Zoë' }) })
    expect(await google.exchangeCode(request)).toEqual({ sub: 'g-1', name: 'Zoë' })
    expect(calls).toHaveLength(1)
    expect(calls[0]?.url).toBe('https://oauth2.googleapis.com/token')
    expect(calls[0]?.init?.method).toBe('POST')
    // A hung Google call must end before the 10 s Lambda timeout.
    expect(calls[0]?.init?.signal).toBeInstanceOf(AbortSignal)
    expect(Object.fromEntries(new URLSearchParams(String(calls[0]?.init?.body)))).toEqual({
      grant_type: 'authorization_code',
      code: 'code-1',
      code_verifier: 'verifier-1',
      client_id: 'client-1',
      client_secret: 'secret-1',
      redirect_uri: 'https://c.example/cb',
    })
  })

  it.each([
    ['a refused exchange', 400, { error: 'invalid_grant', error_description: 'code-1' }],
    ['no ID token', 200, { access_token: 'at-1' }],
    ['a malformed ID token', 200, { id_token: 'not-a-jwt-code-1' }],
    ['claims that are not an object', 200, { id_token: `h.${btoa('"at-1"')}.s` }],
  ])('fails on %s without leaking codes, tokens or secrets', async (_, status, body) => {
    const failure = await port(status, body)
      .google.exchangeCode(request)
      .catch((e: unknown) => e)
    expect(failure).toBeInstanceOf(Error)
    expect(String(failure)).not.toMatch(/code-1|secret-1|verifier-1|at-1/)
    expect((failure as Error).cause).toBeUndefined()
  })
})
