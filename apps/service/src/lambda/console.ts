import {
  completeSignIn,
  googleOverFetch,
  resolveSession,
  signOut,
  startSignIn,
  type GooglePort,
  type SignInAttempt,
} from '@learnn/collaboration'
import {
  createLogger,
  loadConsoleConfig,
  type ConsoleConfig,
  type ConsoleIdentityStore,
  type Logger,
} from '@learnn/shared'
import { createBootstrap, ssmSecrets, type BootstrapDeps } from './bootstrap.js'

/** The Function URL request (payload v2), reduced to what the console reads. */
export interface ConsoleRequest {
  rawPath: string
  rawQueryString: string
  /** Lower-case names. */
  headers: Record<string, string | undefined>
  /** `name=value` pairs. */
  cookies?: string[] | undefined
  requestContext: { http: { method: string } }
}

export interface ConsoleResponse {
  statusCode: number
  headers?: Record<string, string>
  body?: string
  cookies?: string[]
}

export interface ConsoleDeps {
  config: ConsoleConfig
  store: ConsoleIdentityStore
  google: GooglePort
  /** Epoch ms. */
  now: () => number
  logger: Logger
}

type Handler = (req: ConsoleRequest) => Promise<ConsoleResponse>

const START = 'GET /api/auth/start'
const CALLBACK = 'GET /api/auth/callback'
const SESSION_COOKIE = '__Host-footag_session'
const ATTEMPT_COOKIE = '__Host-footag_attempt'
const ATTEMPT_SECONDS = 600

const routeOf = (req: ConsoleRequest) => `${req.requestContext.http.method} ${req.rawPath}`

const setCookie = (name: string, value: string, maxAge: number) =>
  `${name}=${value}; Max-Age=${maxAge}; Path=/; HttpOnly; Secure; SameSite=Lax`

const readCookie = (req: ConsoleRequest, name: string) =>
  req.cookies?.find(c => c.startsWith(`${name}=`))?.slice(name.length + 1)

const redirect = (location: string, cookies: string[] = []): ConsoleResponse => ({
  statusCode: 302,
  headers: { location, 'cache-control': 'no-store' },
  cookies,
})

const json = (statusCode: number, body: unknown): ConsoleResponse => ({
  statusCode,
  headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  body: JSON.stringify(body),
})

const retryPath = (returnTo = '/') =>
  `/sign-in?error=retry${returnTo === '/' ? '' : `&return=${encodeURIComponent(returnTo)}`}`

/** A path on the console itself; anything a browser would resolve elsewhere becomes `/`. */
function returnPath(value: string | null): string {
  const base = 'https://console.invalid'
  if (!value || !URL.canParse(value, base)) return '/'
  const { origin, pathname, search, hash } = new URL(value, base)
  return origin === base && !pathname.startsWith('//') ? pathname + search + hash : '/'
}

const requestedPath = (req: ConsoleRequest) =>
  returnPath(new URLSearchParams(req.rawQueryString).get('return'))

function readAttempt(req: ConsoleRequest): (SignInAttempt & { returnTo: string }) | undefined {
  try {
    const attempt = JSON.parse(
      Buffer.from(readCookie(req, ATTEMPT_COOKIE) ?? '', 'base64url').toString(),
    ) as SignInAttempt & { returnTo: string }
    const { state, nonce, verifier, returnTo } = attempt
    if (![state, nonce, verifier, returnTo].every(v => v && typeof v === 'string')) return undefined
    return { ...attempt, returnTo: returnPath(returnTo) }
  } catch {
    return undefined
  }
}

function start({ config }: ConsoleDeps, req: ConsoleRequest): ConsoleResponse {
  const { attempt, url } = startSignIn(config)
  const value = JSON.stringify({ ...attempt, returnTo: requestedPath(req) })
  return redirect(url, [
    setCookie(ATTEMPT_COOKIE, Buffer.from(value).toString('base64url'), ATTEMPT_SECONDS),
  ])
}

async function callback(deps: ConsoleDeps, req: ConsoleRequest): Promise<ConsoleResponse> {
  const attempt = readAttempt(req)
  const query = new URLSearchParams(req.rawQueryString)
  const result = await completeSignIn({ ...deps, now: deps.now() }, attempt, {
    state: query.get('state') ?? undefined,
    code: query.get('code') ?? undefined,
    error: query.get('error') ?? undefined,
  })
  const cleared = setCookie(ATTEMPT_COOKIE, '', 0)
  if (result.kind === 'refused')
    return redirect(result.reason === 'retry' ? retryPath(attempt?.returnTo) : '/access-refused', [
      cleared,
    ])
  return redirect(attempt?.returnTo ?? '/', [
    cleared,
    setCookie(SESSION_COOKIE, result.token, deps.config.sessionHours * 3600),
  ])
}

async function route(deps: ConsoleDeps, req: ConsoleRequest): Promise<ConsoleResponse> {
  const name = routeOf(req)
  if (name === START) return start(deps, req)
  if (name === CALLBACK) return callback(deps, req)

  const token = readCookie(req, SESSION_COOKIE)
  const user = await resolveSession(deps.store, token, deps.now())
  if (!token || !user) return json(401, { error: 'unauthorized' })
  if (req.requestContext.http.method === 'POST' && req.headers['origin'] !== deps.config.url)
    return json(403, { error: 'forbidden' })

  if (name === 'GET /api/session')
    return json(200, { user: { email: user.email, name: user.name } })
  if (name === 'POST /api/auth/sign-out') {
    await signOut(deps.store, token)
    return {
      statusCode: 204,
      headers: { 'cache-control': 'no-store' },
      cookies: [setCookie(SESSION_COOKIE, '', 0)],
    }
  }
  return json(404, { error: 'not found' })
}

/** Log and answer a failure. Only the error's name and message: the request holds codes and tokens. */
function failed(logger: Logger, req: ConsoleRequest, error: unknown): ConsoleResponse {
  const cause = error instanceof Error ? error : new Error('unknown')
  logger.error({ error: cause.name, message: cause.message }, 'Console request failed')
  const name = routeOf(req)
  if (name === START) return redirect(retryPath(requestedPath(req)))
  if (name === CALLBACK)
    return redirect(retryPath(readAttempt(req)?.returnTo), [setCookie(ATTEMPT_COOKIE, '', 0)])
  return json(503, { error: 'unavailable' })
}

/** Console API (ADR-014): every route but the two sign-in ones needs a valid session. */
export function createConsoleApi(deps: ConsoleDeps): Handler {
  return async req => {
    try {
      return await route(deps, req)
    } catch (error) {
      return failed(deps.logger, req, error)
    }
  }
}

/** Success is memoized per container; a failure is retried from SSM, so a fixed setting needs no redeploy. */
export function createConsoleHandler(bootstrapDeps: BootstrapDeps): Handler {
  const logger = createLogger()
  let api: Handler | undefined
  const init = async (): Promise<Handler> => {
    const { env, ports } = await createBootstrap({ ...bootstrapDeps, seed: false })()
    const config = loadConsoleConfig(env)
    return createConsoleApi({
      config,
      store: ports.collaboration.consoleIdentity,
      google: googleOverFetch(config),
      now: Date.now,
      logger,
    })
  }
  return async req => {
    try {
      api ??= await init()
    } catch (error) {
      return failed(logger, req, error)
    }
    return api(req)
  }
}

/** Lambda Function URL entry. */
export const handler = createConsoleHandler({ env: process.env, secrets: ssmSecrets() })
