import { createHash, randomBytes } from 'node:crypto'
import { setTimeout as pause } from 'node:timers/promises'
import { createLocalJWKSet, jwtVerify, type JSONWebKeySet } from 'jose'

const issuer = 'https://auth.openai.com'
const resource = 'https://api.openai.com/v1'
const registration = 'dynamic_agent_client'
const scopes = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct'
const planScopes = ['resource.invoke', 'chatgpt.tokens.use.direct']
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
  readonly nonce?: string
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

async function revoke(
  send: typeof fetch,
  clientId: string,
  refreshToken: string,
): Promise<RevocationResult> {
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt) await pause(250)
    try {
      const discovery = await request(send, '/.well-known/openid-configuration')
      if (discovery.status >= 500) continue
      if (!discovery.ok) break
      const metadata = (await discovery.json()) as { revocation_endpoint?: string }
      const endpoint = new URL(metadata.revocation_endpoint ?? '')
      if (endpoint.href !== issuer + '/api/accounts/oauth/revoke') break
      const response = await request(send, endpoint.pathname, {
        token: refreshToken,
        token_type_hint: 'refresh_token',
        client_id: clientId,
      })
      if (response.status === 200) return 'revoked'
      if (response.status < 500) break
    } catch {
      // Retry a transient transport failure before clearing custody.
    }
  }
  return 'revocation-unconfirmed'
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

export const codexHostId = (value: unknown): value is string =>
  typeof value === 'string' &&
  /^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)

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
    !['openid', ...planScopes].every(scope => granted.includes(scope))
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

async function identityKeys(send: typeof fetch, signal: AbortSignal) {
  const keys = await request(send, '/.well-known/jwks.json', undefined, signal)
  if (!keys.ok) throw new Error('ChatGPT identity verification unavailable')
  return createLocalJWKSet((await keys.json()) as JSONWebKeySet)
}

async function verifyIdentity(
  { nonce, knownAccount, now }: Pick<Exchange, 'nonce' | 'knownAccount' | 'now'>,
  idToken: string,
  clientId: string,
  keys: Awaited<ReturnType<typeof identityKeys>>,
) {
  const { payload } = await jwtVerify(idToken, keys, {
    issuer,
    audience: clientId,
    algorithms: ['RS256'],
    requiredClaims: ['exp', 'sub', 'nonce'],
    currentDate: new Date(now()),
  })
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

interface Transfer {
  readonly idToken: string
  readonly accessToken: string
  readonly refreshToken: string
}

function codexGrant(
  send: typeof fetch,
  now: () => number,
  { clientId, accountId }: CodexRegistration,
  { expiresAt, accessToken, refreshToken, idToken }: Transfer & { expiresAt: number },
) {
  let token: string | undefined = accessToken
  let refresh: string | undefined = refreshToken
  let revocation: Promise<RevocationResult> | undefined
  const abort = new AbortController()
  return {
    accountId,
    registration: { clientId, accountId } satisfies CodexRegistration,
    expiresAt,

    /** Hand custody to the exact authorized SSH run, or retain revocation responsibility. */
    async transfer(accept: (payload: string) => Promise<boolean>) {
      if (!token || !refresh || now() >= expiresAt) return false
      const payload = JSON.stringify({ accessToken: token, refreshToken: refresh, idToken })
      token = undefined
      if (!(await accept(payload))) return false
      refresh = undefined
      return true
    },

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
      if (refresh) revocation = revoke(send, clientId, refresh)
      refresh = undefined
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
    const subject = await verifyIdentity(
      exchange,
      idToken,
      clientId,
      await identityKeys(send, signal),
    )
    const expiresAt = issuedAt + seconds * 1000
    if (signal.aborted || now() >= deadline || now() >= expiresAt)
      throw new Error('ChatGPT sign-in expired')
    return codexGrant(
      send,
      now,
      { clientId, accountId: subject },
      { expiresAt, accessToken, refreshToken, idToken },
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
    !codexHostId(hostId)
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
  nonce = randomBytes(32).toString('base64url'),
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
    nonce,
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

function readTransfer(raw: string): Transfer {
  const parsed = JSON.parse(raw) as Partial<Transfer>
  if (
    !parsed ||
    Object.keys(parsed).length !== 3 ||
    ![parsed.idToken, parsed.accessToken, parsed.refreshToken].every(nonemptyString)
  )
    throw Error('ChatGPT credential transfer refused')
  return parsed as Transfer
}

async function planExpiry(
  token: string,
  registration: CodexRegistration,
  keys: Awaited<ReturnType<typeof identityKeys>>,
  now: () => number,
) {
  const { payload } = await jwtVerify(token, keys, {
    issuer,
    audience: resource,
    algorithms: ['RS256'],
    requiredClaims: ['exp', 'iat', 'sub', 'scope', 'client_id'],
    maxTokenAge: '5 minutes',
    currentDate: new Date(now()),
  })
  const granted = typeof payload['scope'] === 'string' ? payload['scope'].split(/\s+/) : []
  if (
    payload.sub !== registration.accountId ||
    payload['client_id'] !== registration.clientId ||
    !planScopes.every(scope => granted.includes(scope))
  )
    return undefined
  return payload.exp! * 1000
}

/** Re-verify the transferred credentials against this run's nonce and provisioned registration. */
export async function verifyCodexTransfer(
  raw: string,
  {
    registration,
    nonce,
    fetch: send,
    signal,
    now = Date.now,
  }: {
    readonly registration: CodexRegistration
    readonly nonce: string
    readonly fetch: typeof fetch
    readonly signal: AbortSignal
    readonly now?: () => number
  },
) {
  if (signal.aborted || raw.length > 65536 || !issuedClientId(registration.clientId))
    return undefined
  try {
    const tokens = readTransfer(raw)
    const keys = await identityKeys(send, signal)
    await verifyIdentity(
      { nonce, knownAccount: registration.accountId, now },
      tokens.idToken,
      registration.clientId,
      keys,
    )
    const expiresAt = await planExpiry(tokens.accessToken, registration, keys, now)
    if (signal.aborted || !expiresAt || now() >= expiresAt) return undefined
    return codexGrant(send, now, registration, { ...tokens, expiresAt })
  } catch {
    return undefined
  }
}
