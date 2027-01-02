import { generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import { PassThrough } from 'node:stream'
import { verifyCodexTransfer } from '@learnn/execution'
import { expect, it } from 'vitest'
import { authorizeSharedCodex } from './shared-codex-login.js'

const issuer = 'https://auth.openai.com'
const resource = 'https://api.openai.com/v1'
const registration = { clientId: 'oaiapp_synthetic', accountId: 'synthetic-user' }
const hostId = 'urn:uuid:1bf26f10-77ca-4ba4-906b-b5d090ad805d'
const vmId = 'urn:uuid:59f94532-51f3-4e0d-8956-e8bc7df2f0e7'
const scopes = 'openid resource.invoke chatgpt.tokens.use.direct'
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })

function jwt(claims: Record<string, unknown>) {
  const encode = (fields: unknown) => Buffer.from(JSON.stringify(fields)).toString('base64url')
  const body = encode({ alg: 'RS256', kid: 'test' }) + '.' + encode(claims)
  return body + '.' + sign('sha256', Buffer.from(body), privateKey).toString('base64url')
}

function fixture(extra: Record<string, unknown> = {}, expectedNonce?: string) {
  const signal = AbortSignal.timeout(3500)
  const nonce = randomBytes(32).toString('base64url')
  const iat = Math.floor(Date.now() / 1000)
  const claims = { iss: issuer, sub: registration.accountId, iat, exp: iat + 600 }
  const accessToken = jwt({
    ...claims,
    aud: resource,
    client_id: registration.clientId,
    scope: scopes,
    ...extra,
  })
  const revoked = []
  const send: typeof fetch = async (url, init) => {
    switch (String(url)) {
      case issuer + '/.well-known/jwks.json':
        return Response.json({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'test' }] })
      case issuer + '/.well-known/openid-configuration':
        return Response.json({ revocation_endpoint: issuer + '/api/accounts/oauth/revoke' })
      case issuer + '/api/accounts/oauth/token':
        expect(new URLSearchParams(String(init?.body)).get('client_id')).toBe(registration.clientId)
        return Response.json({
          id_token: jwt({ ...claims, aud: registration.clientId, nonce }),
          access_token: accessToken,
          refresh_token: 'synthetic-renewable-token',
          expires_in: 600,
          token_type: 'Bearer',
          scope: scopes,
        })
      case issuer + '/api/accounts/oauth/revoke':
        revoked.push(new URLSearchParams(String(init?.body)).get('token'))
        return new Response(null)
      default:
        throw Error('Unexpected offline provider route')
    }
  }
  const input = new PassThrough()
  const output = new PassThrough()
  const accepted = Promise.withResolvers<boolean>()
  const vm = (async () => {
    let payload = ''
    for await (const chunk of output) payload += String(chunk)
    const grant = await verifyCodexTransfer(payload, {
      registration,
      nonce: expectedNonce ?? nonce,
      fetch: send,
      signal,
    })
    accepted.resolve(!!grant)
    return grant
  })().catch(error => {
    accepted.resolve(false)
    throw error
  })
  const local = authorizeSharedCodex(
    { input, output, accepted: accepted.promise },
    {
      hostId,
      returning: registration,
      fetch: send,
      signal,
      async openBrowser(url) {
        expect(url.searchParams.get('nonce')).toBe(nonce)
        expect(url.searchParams.get('ext_agent_host_id')).toBe(hostId)
        const callback = new URL(url.searchParams.get('redirect_uri')!)
        callback.searchParams.set('state', url.searchParams.get('state')!)
        callback.searchParams.set('code', 'synthetic-code')
        expect((await fetch(callback, { signal })).status).toBe(200)
      },
    },
  )
  input.end(`${nonce} ${vmId}\n`)
  return { local, vm, revoked, signal, accessToken }
}

it('exchanges a private browser callback, verifies the SSH grant and uses it once', async () => {
  const f = fixture()
  expect(await f.local).toBe(true)
  const grant = await f.vm
  expect(grant?.registration).toEqual(registration)
  expect(JSON.stringify(grant)).not.toContain(f.accessToken)
  expect(
    await grant?.start(async (args, environment) => {
      expect(args).toContain('model_providers.openai_chatgpt_plan.env_key="ACCESS_TOKEN"')
      expect(environment).toEqual({ ACCESS_TOKEN: f.accessToken })
      return 'completed'
    }, f.signal),
  ).toBe(true)
  expect(await grant?.start(async () => 'completed', f.signal)).toBe(false)
  expect(f.revoked).toEqual([])
  expect(await grant?.disconnect()).toBe('revoked')
  expect(f.revoked).toEqual(['synthetic-renewable-token'])
})

it.each([
  { sub: 'another-member' },
  { client_id: 'oaiapp_other' },
  { aud: 'https://other-resource.test' },
  { iss: 'https://other-issuer.test' },
  { scope: 'openid resource.invoke' },
  { iat: 1 },
  { exp: 1 },
])('refuses a misbound, stale or unauthorized access claim %j', async extra => {
  const f = fixture(extra)
  expect(await f.local).toBe(false)
  expect(await f.vm).toBeUndefined()
  expect(f.revoked).toEqual(['synthetic-renewable-token'])
})

it('rejects replay of a credential issued for a different run challenge', async () => {
  const f = fixture({}, randomBytes(32).toString('base64url'))
  expect(await f.local).toBe(false)
  expect(await f.vm).toBeUndefined()
  expect(f.revoked).toEqual(['synthetic-renewable-token'])
})
