import { createHash, randomBytes } from 'node:crypto'
import { createLocalJWKSet, jwtVerify, type JSONWebKeySet } from 'jose'

const issuer = 'https://auth.openai.com'
const resource = 'https://api.openai.com/v1'
const registration = 'dynamic_agent_client'
const scopes = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct'
const timeoutMs = 10_000
const authorizationLifetimeMs = 5 * 60_000

export interface CodexRegistration {
  readonly clientId: string
  readonly accountId: string
}

interface SignInOptions {
  readonly callbackUri: string
  readonly hostId: string
  readonly fetch: typeof fetch
  readonly now?: () => number
  readonly returning?: CodexRegistration
}

interface Tokens {
  access_token?: unknown
  refresh_token?: unknown
  id_token?: unknown
  token_type?: unknown
  expires_in?: unknown
  scope?: unknown
}

type RevocationResult = 'revoked' | 'revocation-unconfirmed'

/** The trusted launcher supplies a clean private domain and stops its process on abort. */
export type LaunchCodexPlan = (
  args: readonly string[],
  env: Readonly<{ ACCESS_TOKEN: string }>,
  signal: AbortSignal,
) => Promise<'completed' | 'failed' | 'interrupted'>

function once(params: URLSearchParams, name: string) {
  const values = params.getAll(name)
  return values.length === 1 ? values[0] : undefined
}

function revoke(
  send: typeof fetch,
  clientId: string,
  refreshToken: string,
): Promise<RevocationResult> {
  return request(send, '/api/accounts/oauth/revoke', {
    token: refreshToken,
    token_type_hint: 'refresh_token',
    client_id: clientId,
  }).then(
    response => (response.status === 200 ? 'revoked' : 'revocation-unconfirmed'),
    () => 'revocation-unconfirmed',
  )
}

async function request(
  send: typeof fetch,
  path: string,
  form?: Record<string, string>,
  signal?: AbortSignal,
) {
  const timeout = AbortSignal.timeout(timeoutMs)
  return send(issuer + path, {
    redirect: 'error',
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    ...(form ? { method: 'POST', body: new URLSearchParams(form) } : {}),
  })
}

const nonemptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0

const issuedClientId = (value: unknown): value is string =>
  typeof value === 'string' && /^oaiapp_[a-z0-9_-]+$/i.test(value)

function validLifetime(seconds: unknown): seconds is number {
  return (
    typeof seconds === 'number' && Number.isSafeInteger(seconds) && seconds > 0 && seconds <= 3600
  )
}

function readPlanTokens(tokens: Tokens) {
  const {
    access_token: accessToken,
    id_token: idToken,
    token_type: type,
    expires_in: seconds,
  } = tokens
  const granted = typeof tokens.scope === 'string' ? tokens.scope.split(/\s+/) : []
  if (
    !nonemptyString(accessToken) ||
    !nonemptyString(idToken) ||
    typeof type !== 'string' ||
    type.toLowerCase() !== 'bearer' ||
    !validLifetime(seconds) ||
    !['openid', 'resource.invoke', 'chatgpt.tokens.use.direct'].every(scope =>
      granted.includes(scope),
    )
  )
    throw new Error('Incomplete ChatGPT plan grant')
  return { accessToken, idToken, seconds }
}

function isLocalCallback(callback: URL, redirect: URL, state: string) {
  return (
    callback.origin === redirect.origin &&
    callback.pathname === redirect.pathname &&
    !callback.username &&
    !callback.password &&
    !callback.hash &&
    once(callback.searchParams, 'state') === state
  )
}

function callbackGrant(params: URLSearchParams, knownClient: string | undefined) {
  const suppliedClient = once(params, 'client_id')
  const clientId = knownClient ?? suppliedClient
  const code = once(params, 'code')
  if (
    params.has('error') ||
    (params.has('iss') && once(params, 'iss') !== issuer) ||
    !issuedClientId(clientId) ||
    (params.has('client_id') && suppliedClient !== clientId) ||
    !nonemptyString(code)
  )
    return undefined
  return { clientId, code }
}

async function verifyIdentity(
  { send, nonce, knownAccount, now }: Exchange,
  idToken: string,
  clientId: string,
  signal: AbortSignal,
) {
  const keys = await request(send, '/.well-known/jwks.json', undefined, signal)
  if (!keys.ok) throw new Error('ChatGPT identity verification unavailable')
  const { payload } = await jwtVerify(
    idToken,
    createLocalJWKSet((await keys.json()) as JSONWebKeySet),
    {
      issuer,
      audience: clientId,
      algorithms: ['RS256'],
      requiredClaims: ['exp', 'sub', 'nonce'],
      currentDate: new Date(now()),
    },
  )
  if (
    payload.aud !== clientId ||
    !nonemptyString(payload.sub) ||
    (knownAccount !== undefined && payload.sub !== knownAccount) ||
    payload['nonce'] !== nonce
  )
    throw new Error('ChatGPT identity could not be bound')
  return payload.sub
}

const codexPlanArgs = Object.freeze([
  'app-server',
  '--listen',
  'stdio://',
  '-c',
  'model_provider="openai_chatgpt_plan"',
  '-c',
  'model_providers.openai_chatgpt_plan.name="ChatGPT plan"',
  '-c',
  'model_providers.openai_chatgpt_plan.base_url="https://api.openai.com/v1"',
  '-c',
  'model_providers.openai_chatgpt_plan.env_key="ACCESS_TOKEN"',
  '-c',
  'model_providers.openai_chatgpt_plan.wire_api="responses"',
  '-c',
  'model_providers.openai_chatgpt_plan.requires_openai_auth=false',
  '-c',
  'model_providers.openai_chatgpt_plan.supports_websockets=false',
] as const)

function codexGrant(
  send: typeof fetch,
  now: () => number,
  { clientId, accountId }: CodexRegistration,
  {
    expiresAt,
    accessToken,
    refreshToken,
  }: { expiresAt: number; accessToken: string; refreshToken: string },
) {
  let token: string | undefined = accessToken
  let refresh: string | undefined = refreshToken
  let revocation: Promise<RevocationResult> | undefined
  const abort = new AbortController()
  return {
    accountId,
    registration: { clientId, accountId } satisfies CodexRegistration,
    expiresAt,

    /** Only a trusted provider process gets the token. This adapter has no fallback. */
    async start(launch: LaunchCodexPlan, signal: AbortSignal) {
      if (!token || now() >= expiresAt || signal.aborted) return false
      const credential = token
      token = undefined
      const expires = AbortSignal.timeout(Math.max(1, expiresAt - now()))
      const lifetime = AbortSignal.any([signal, abort.signal, expires])
      try {
        const status = await launch(codexPlanArgs, { ACCESS_TOKEN: credential }, lifetime)
        return status === 'completed' && !lifetime.aborted
      } catch {
        return false
      }
    },

    disconnect() {
      token = undefined
      abort.abort()
      if (refresh) {
        const credential = refresh
        refresh = undefined
        revocation = revoke(send, clientId, credential)
      }
      return revocation ?? Promise.resolve('revocation-unconfirmed' as const)
    },
  }
}

interface Exchange {
  send: typeof fetch
  now: () => number
  deadline: number
  redirect: URL
  verifier: string
  nonce: string
  knownAccount: string | undefined
}

async function exchangeGrant(
  exchange: Exchange,
  { clientId, code }: { clientId: string; code: string },
  signal: AbortSignal,
) {
  const { send, now, deadline, redirect, verifier } = exchange
  let refreshToken: string | undefined
  try {
    // Allow the bounded exchange to return a refresh token for cleanup even if the user cancels.
    const response = await request(send, '/api/accounts/oauth/token', {
      grant_type: 'authorization_code',
      client_id: clientId,
      code,
      code_verifier: verifier,
      redirect_uri: redirect.href,
      resource,
    })
    if (!response.ok) return undefined
    const issuedAt = now()
    const tokens = (await response.json()) as Tokens
    if (!nonemptyString(tokens.refresh_token)) throw new Error('Renewable sign-in unavailable')
    refreshToken = tokens.refresh_token
    const { accessToken, idToken, seconds } = readPlanTokens(tokens)
    const subject = await verifyIdentity(exchange, idToken, clientId, signal)
    const expiresAt = issuedAt + seconds * 1000
    if (signal.aborted || now() >= deadline || now() >= expiresAt)
      throw new Error('ChatGPT sign-in expired')
    return codexGrant(
      send,
      now,
      { clientId, accountId: subject },
      { expiresAt, accessToken, refreshToken },
    )
  } catch {
    if (refreshToken && (await revoke(send, clientId, refreshToken)) !== 'revoked')
      throw new Error('ChatGPT sign-in refused. Revocation unconfirmed.')
    return undefined
  }
}

function loopbackRedirect(callbackUri: string, hostId: string) {
  const redirect = new URL(callbackUri)
  if (
    !/^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/.test(callbackUri) ||
    redirect.href !== callbackUri ||
    !/^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(hostId)
  )
    throw new Error('Expected a private loopback callback and an opaque host ID')
  return redirect
}

function authorizeUrl(
  { redirect, verifier, nonce }: Exchange,
  hostId: string,
  state: string,
  knownClient?: string,
) {
  const url = new URL(issuer + '/api/accounts/authorize')
  url.search = new URLSearchParams({
    response_type: 'code',
    client_id: knownClient ?? registration,
    ...(knownClient ? {} : { agent_name_hint: 'FooTag' }),
    ext_agent_host_id: hostId,
    redirect_uri: redirect.href,
    resource,
    scope: scopes,
    state,
    nonce,
    code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
  }).toString()
  return url
}

/** OSS dynamic registration for a user-controlled loopback listener and a fresh run. */
export function beginCodexSignIn({
  callbackUri,
  hostId,
  fetch: send,
  now = Date.now,
  returning,
}: SignInOptions) {
  const redirect = loopbackRedirect(callbackUri, hostId)
  const knownClient = returning?.clientId
  const knownAccount = returning?.accountId
  if (returning && (!issuedClientId(knownClient) || !nonemptyString(knownAccount)))
    throw new Error('Invalid ChatGPT registration')
  const state = randomBytes(32).toString('base64url')
  const deadline = now() + authorizationLifetimeMs
  const exchange = {
    send,
    now,
    deadline,
    redirect,
    knownAccount,
    nonce: randomBytes(32).toString('base64url'),
    verifier: randomBytes(32).toString('base64url'),
  }
  let spent = false

  return {
    authorizationUrl: authorizeUrl(exchange, hostId, state, knownClient),
    async complete(callback: URL, signal = new AbortController().signal) {
      if (
        spent ||
        now() >= deadline ||
        signal.aborted ||
        !isLocalCallback(callback, redirect, state)
      )
        return undefined
      spent = true
      const grant = callbackGrant(callback.searchParams, knownClient)
      return grant ? await exchangeGrant(exchange, grant, signal) : undefined
    },
  }
}
