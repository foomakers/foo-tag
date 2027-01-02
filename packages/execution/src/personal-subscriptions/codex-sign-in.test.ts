import { createHash, generateKeyPairSync } from 'node:crypto'
import { exportJWK, SignJWT } from 'jose'
import { expect, it } from 'vitest'
import { beginCodexSignIn } from './codex-sign-in.js'

const endpoint = 'https://auth.openai.com'
const callbackUri = 'http://127.0.0.1:1455/auth/callback'
const hostId = 'urn:uuid:2d5302b3-8a79-4bf4-b3fe-a21a63598b7b'
const clientId = 'oaiapp_fake-registration'
const now = Date.parse('2030-01-01T00:00:00Z')
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })

type FixtureOptions = {
  scope?: string
  audience?: string
  issuer?: string
  nonce?: string
  expired?: boolean
  badSignature?: boolean
  tokenStatus?: number
  revokeStatus?: number
  subject?: string
  returning?: { clientId: string; accountId: string }
}

async function fakeTokens(options: FixtureOptions, nonce: string | null) {
  if (options.tokenStatus)
    return new Response('synthetic private error', { status: options.tokenStatus })
  const idToken = await new SignJWT({ nonce: options.nonce ?? nonce })
    .setProtectedHeader({ alg: 'RS256', kid: 'fixture' })
    .setIssuer(options.issuer ?? endpoint)
    .setAudience(options.audience ?? clientId)
    .setSubject(options.subject ?? 'fake-provider-subject')
    .setExpirationTime(now / 1000 + (options.expired ? -1 : 600))
    .sign(privateKey)
  return Response.json({
    token_type: 'Bearer',
    access_token: 'fake-access-token',
    refresh_token: 'fake-refresh-token',
    id_token: options.badSignature ? idToken + 'x' : idToken,
    expires_in: 600,
    scope: options.scope ?? 'openid resource.invoke chatgpt.tokens.use.direct offline_access',
  })
}

function fixture(options: FixtureOptions = {}) {
  const requests: { url: string; init?: RequestInit | undefined }[] = []
  const login = beginCodexSignIn({
    callbackUri,
    hostId,
    ...(options.returning ? { returning: options.returning } : {}),
    now: () => now,
    fetch: async (url, init) => {
      requests.push({ url: String(url), init })
      switch (url) {
        case endpoint + '/api/accounts/oauth/token':
          return fakeTokens(options, login.authorizationUrl.searchParams.get('nonce'))
        case endpoint + '/.well-known/jwks.json':
          return Response.json({
            keys: [{ ...(await exportJWK(publicKey)), kid: 'fixture', alg: 'RS256' }],
          })
        case endpoint + '/.well-known/openid-configuration':
          return Response.json({ revocation_endpoint: endpoint + '/api/accounts/oauth/revoke' })
        case endpoint + '/api/accounts/oauth/revoke':
          return new Response(null, { status: options.revokeStatus ?? 200 })
        default:
          throw new Error('unexpected provider request')
      }
    },
  })
  const cb = new URL(callbackUri)
  cb.searchParams.set('state', login.authorizationUrl.searchParams.get('state')!)
  cb.searchParams.set('client_id', clientId)
  cb.searchParams.set('code', 'fake-code')
  return { login, cb, requests }
}

it('uses the OSS registration protocol and returns a single-run grant only after verification', async () => {
  const { login, cb, requests } = fixture()
  const auth = login.authorizationUrl
  expect(auth.origin + auth.pathname).toBe(endpoint + '/api/accounts/authorize')
  expect(Object.fromEntries(auth.searchParams)).toMatchObject({
    client_id: 'dynamic_agent_client',
    ext_agent_host_id: hostId,
    agent_name_hint: 'FooTag',
    redirect_uri: callbackUri,
    resource: 'https://api.openai.com/v1',
    code_challenge_method: 'S256',
  })
  expect(auth.searchParams.get('scope')).toContain('chatgpt.tokens.use.direct')
  const grant = await login.complete(cb)
  expect(grant).toMatchObject({ accountId: 'fake-provider-subject', expiresAt: now + 600_000 })
  expect(JSON.stringify(grant)).not.toContain('fake-access-token')
  const exchange = requests[0]?.init
  expect(exchange?.redirect).toBe('error')
  const form = new URLSearchParams(String(exchange?.body))
  expect(Object.fromEntries(form)).toMatchObject({
    grant_type: 'authorization_code',
    client_id: clientId,
    code: 'fake-code',
    redirect_uri: callbackUri,
    resource: 'https://api.openai.com/v1',
  })
  expect(createHash('sha256').update(form.get('code_verifier')!).digest('base64url')).toBe(
    auth.searchParams.get('code_challenge'),
  )
  await expect(login.complete(cb)).resolves.toBeUndefined()
  await expect(grant?.disconnect()).resolves.toBe('revoked')
  expect(Object.fromEntries(new URLSearchParams(String(requests[3]?.init?.body)))).toEqual({
    client_id: clientId,
    token: 'fake-refresh-token',
    token_type_hint: 'refresh_token',
  })
  await expect(grant?.disconnect()).resolves.toBe('revoked')
  expect(requests).toHaveLength(4)
})

it.each([
  ['state', 'wrong'],
  ['client_id', 'dynamic_agent_client'],
  ['error', 'access_denied'],
  ['code', ''],
  ['iss', 'https://other.example.test'],
])('rejects a callback with invalid %s before sending credentials', async (key, value) => {
  const { login, cb, requests } = fixture()
  cb.searchParams.set(key, value)
  await expect(login.complete(cb)).resolves.toBeUndefined()
  expect(requests).toEqual([])
})

it.each([
  { badSignature: true },
  { issuer: 'https://wrong.example.test' },
  { nonce: 'wrong' },
  { expired: true },
  { audience: 'wrong' },
  { scope: 'openid resource.invoke' },
])(
  'rejects an unverified identity or missing consent and revokes the renewable grant (%j)',
  async options => {
    const { login, cb, requests } = fixture(options)
    await expect(login.complete(cb)).resolves.toBeUndefined()
    expect(requests.at(-1)?.url).toBe(endpoint + '/api/accounts/oauth/revoke')
  },
)

it('refuses a provider outage with no fallback', async () => {
  const { login, cb, requests } = fixture({ tokenStatus: 503 })
  await expect(login.complete(cb)).resolves.toBeUndefined()
  expect(requests.map(request => request.url)).toEqual([endpoint + '/api/accounts/oauth/token'])
})

it('invalidates locally even if remote revocation is unavailable', async () => {
  const { login, cb } = fixture({ revokeStatus: 503 })
  const grant = await login.complete(cb)
  await expect(grant?.disconnect()).resolves.toBe('revocation-unconfirmed')
  await expect(grant?.disconnect()).resolves.toBe('revocation-unconfirmed')
})

it('hands only the plan credential to a trusted app-server launch and aborts on disconnect', async () => {
  const { login, cb } = fixture()
  const grant = await login.complete(cb)
  const started = Promise.withResolvers<AbortSignal>()
  const run = grant!.start(async (args, env, signal) => {
    expect(args).toEqual(
      expect.arrayContaining([
        'app-server',
        'stdio://',
        'model_providers.openai_chatgpt_plan.base_url="https://api.openai.com/v1"',
        'model_providers.openai_chatgpt_plan.env_key="ACCESS_TOKEN"',
      ]),
    )
    expect(env).toEqual({ ACCESS_TOKEN: 'fake-access-token' })
    started.resolve(signal)
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
    return 'interrupted'
  }, new AbortController().signal)
  const signal = await started.promise
  await expect(
    grant!.start(async () => {
      throw Error('attempted replay')
    }, new AbortController().signal),
  ).resolves.toBe(false)
  await expect(grant!.disconnect()).resolves.toBe('revoked')
  expect(signal.aborted).toBe(true)
  await expect(run).resolves.toBe(false)
})

it('reauthorizes the issued registration without reusing an old credential', async () => {
  const returning = { clientId, accountId: 'fake-provider-subject' }
  const { login, cb, requests } = fixture({ returning })
  expect(login.authorizationUrl.searchParams.get('client_id')).toBe(clientId)
  expect(login.authorizationUrl.searchParams.has('agent_name_hint')).toBe(false)
  cb.searchParams.delete('client_id')
  const grant = await login.complete(cb)
  expect(grant?.registration).toEqual(returning)
  expect(new URLSearchParams(String(requests[0]?.init?.body)).get('client_id')).toBe(clientId)
  await grant?.disconnect()
})

it('refuses registration replacement before exchange and account replacement after exchange', async () => {
  const returning = { clientId, accountId: 'fake-provider-subject' }
  const wrongClient = fixture({ returning })
  wrongClient.cb.searchParams.set('client_id', 'oaiapp_different-registration')
  await expect(wrongClient.login.complete(wrongClient.cb)).resolves.toBeUndefined()
  expect(wrongClient.requests).toEqual([])

  const wrongAccount = fixture({ returning, subject: 'fake-other-user' })
  await expect(wrongAccount.login.complete(wrongAccount.cb)).resolves.toBeUndefined()
  expect(wrongAccount.requests.at(-1)?.url).toBe(endpoint + '/api/accounts/oauth/revoke')
})

it.each(['failed', 'interrupted', 'completed'] as const)(
  'uses the actual app-server terminal status (%s)',
  async status => {
    const { login, cb } = fixture()
    const grant = await login.complete(cb)
    await expect(grant!.start(async () => status, new AbortController().signal)).resolves.toBe(
      status === 'completed',
    )
    await grant!.disconnect()
  },
)
