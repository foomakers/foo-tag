import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import { PassThrough } from 'node:stream'
import { beginCodexRunExchange } from '@learnn/execution'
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

function fixture(
  extra: Record<string, unknown> = {},
  issuedNonce?: string,
  payloadOverride: Record<string, unknown> = {},
) {
  const signal = AbortSignal.timeout(3500)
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
  const codes = new Map<string, URL>()
  const browser = Promise.withResolvers<number>()
  let exchanges = 0
  const send: typeof fetch = async (url, init = {}) => {
    switch (String(url)) {
      case issuer + '/.well-known/jwks.json':
        return Response.json({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'test' }] })
      case issuer + '/.well-known/openid-configuration':
        return Response.json({ revocation_endpoint: issuer + '/api/accounts/oauth/revoke' })
      case issuer + '/api/accounts/oauth/token': {
        exchanges++
        const form = new URLSearchParams(String(init.body))
        const code = form.get('code')!
        const authorization = codes.get(code)
        codes.delete(code)
        const challenge = createHash('sha256')
          .update(form.get('code_verifier')!)
          .digest('base64url')
        if (
          !authorization ||
          challenge !== authorization.searchParams.get('code_challenge') ||
          form.get('redirect_uri') !== authorization.searchParams.get('redirect_uri')
        )
          return new Response(null, { status: 400 })
        expect(Object.fromEntries(form)).toMatchObject({
          client_id: registration.clientId,
          resource,
          grant_type: 'authorization_code',
        })
        return Response.json({
          id_token: jwt({
            ...claims,
            aud: registration.clientId,
            nonce: issuedNonce ?? authorization.searchParams.get('nonce'),
          }),
          access_token: accessToken,
          refresh_token: 'synthetic-renewable-token',
          expires_in: 600,
          token_type: 'Bearer',
          scope: scopes,
        })
      }
      case issuer + '/api/accounts/oauth/revoke':
        revoked.push(new URLSearchParams(String(init.body)).get('token'))
        return new Response(null)
      default:
        throw Error('Unexpected offline provider route')
    }
  }
  const exchange = beginCodexRunExchange({ hostId: vmId, registration, fetch: send })
  const input = new PassThrough()
  const output = new PassThrough()
  const accepted = Promise.withResolvers<boolean>()
  const vm = (async () => {
    let payload = ''
    for await (const chunk of output) payload += String(chunk)
    const transferred = JSON.stringify({ ...JSON.parse(payload || '{}'), ...payloadOverride })
    const grant = await exchange.complete(transferred, signal)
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
      signal,
      async openBrowser(url) {
        expect(url.searchParams.get('nonce')).toBe(exchange.nonce)
        expect(url.searchParams.get('code_challenge')).toBe(exchange.codeChallenge)
        expect(url.searchParams.get('ext_agent_host_id')).toBe(hostId)
        const callback = new URL(url.searchParams.get('redirect_uri')!)
        callback.searchParams.set('state', url.searchParams.get('state')!)
        const otherRun = new URL(url)
        otherRun.searchParams.set('code_challenge', randomBytes(32).toString('base64url'))
        codes.set('synthetic-other-run-code', otherRun)
        codes.set('synthetic-code', url)
        callback.searchParams.set('code', 'synthetic-code')
        browser.resolve((await fetch(callback, { signal })).status)
      },
    },
  )
  input.end(`${exchange.nonce} ${exchange.codeChallenge} ${vmId}\n`)
  return {
    local,
    vm,
    revoked,
    signal,
    accessToken,
    browser: browser.promise,
    exchanges: () => exchanges,
  }
}

it('redeems a private browser code in the broker and uses the resulting grant once', async () => {
  const f = fixture()
  expect(await f.local).toBe(true)
  expect(await f.browser).toBe(200)
  expect(f.exchanges()).toBe(1)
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

it('refuses independently supplied inference credentials for the same account and client', async () => {
  const iat = Math.floor(Date.now() / 1000)
  const otherAccessToken = jwt({
    iss: issuer,
    sub: registration.accountId,
    aud: resource,
    client_id: registration.clientId,
    scope: scopes,
    iat,
    exp: iat + 600,
    jti: 'different-grant',
  })
  const f = fixture({}, undefined, { accessToken: otherAccessToken })
  const grant = await f.vm
  await grant?.disconnect()
  expect(grant).toBeUndefined()
  expect(await f.local).toBe(false)
  expect(await f.browser).toBe(400)
  expect(f.exchanges()).toBe(0)
})

it('refuses independently supplied revocation credentials', async () => {
  const f = fixture({}, undefined, { refreshToken: 'different-renewable-grant' })
  const grant = await f.vm
  await grant?.disconnect()
  expect(grant).toBeUndefined()
  expect(await f.local).toBe(false)
  expect(await f.browser).toBe(400)
  expect(f.exchanges()).toBe(0)
  expect(f.revoked).toEqual([])
})

it('refuses a code bound to another run before taking credential custody', async () => {
  const f = fixture({}, undefined, { code: 'synthetic-other-run-code' })
  expect(await f.local).toBe(false)
  expect(await f.browser).toBe(400)
  expect(await f.vm).toBeUndefined()
  expect(f.exchanges()).toBe(1)
  expect(f.revoked).toEqual([])
})
