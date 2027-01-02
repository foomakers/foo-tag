import { once } from 'node:events'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import {
  beginCodexRunAuthorization,
  beginCodexSignIn,
  type CodexRegistration,
} from './codex-sign-in.js'

const host = '127.0.0.1'
const callbackPath = '/auth/callback'
const signInTimeoutMs = 5 * 60_000
type Login<Result> = {
  authorizationUrl: URL
  complete(callback: URL, signal: AbortSignal): Promise<Result | undefined>
}

interface BrowserOptions {
  readonly openBrowser: (authorizationUrl: URL) => Promise<void>
  readonly signal: AbortSignal
}

interface LoopbackOptions extends BrowserOptions {
  readonly hostId: string
  readonly fetch: typeof fetch
  readonly returning?: CodexRegistration
}

function reply(response: ServerResponse, success: boolean) {
  response.writeHead(success ? 200 : 400, {
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
    'content-type': 'text/plain; charset=utf-8',
    connection: 'close',
  })
  response.end(success ? 'Sign-in complete. You can close this tab.' : 'Sign-in was refused.')
}

function callbackUrl(
  request: IncomingMessage,
  hostAndPort: string,
  login: Pick<Login<unknown>, 'authorizationUrl'>,
): URL | undefined {
  if (
    request.method !== 'GET' ||
    request.headers.host !== hostAndPort ||
    !request.url?.startsWith(callbackPath + '?')
  )
    return undefined

  const url = new URL('http://' + hostAndPort + request.url)
  const states = url.searchParams.getAll('state')
  return states.length === 1 && states[0] === login.authorizationUrl.searchParams.get('state')
    ? url
    : undefined
}

function privateListener<Result>(signal: AbortSignal) {
  let finish!: (result: Result | undefined) => void
  let reject!: (error: Error) => void
  const completion = new Promise<Result | undefined>((resolve, fail) => {
    finish = resolve
    reject = fail
  })
  let login: Login<Result> | undefined
  let address = ''
  let active = false
  const onAbort = () => {
    if (!active) finish(undefined)
  }
  const server = createServer((request, response) => {
    if (!login || active || signal.aborted) return reply(response, false)
    const callback = callbackUrl(request, address, login)
    if (!callback) return reply(response, false)

    active = true
    void login.complete(callback, signal).then(
      grant => {
        finish(grant)
        reply(response, grant !== undefined)
      },
      error => {
        reject(error)
        reply(response, false)
      },
    )
  })
  signal.addEventListener('abort', onAbort, { once: true })
  return {
    server,
    completion,
    configure(hostAndPort: string, attempt: Login<Result>) {
      address = hostAndPort
      login = attempt
    },
    close() {
      signal.removeEventListener('abort', onAbort)
      server.close()
      if (signal.aborted) server.closeAllConnections()
    },
  }
}

async function loopback<Result>(
  { openBrowser, signal: abort }: BrowserOptions,
  begin: (callbackUri: string) => Login<Result>,
) {
  if (abort.aborted) return undefined
  const browser = new AbortController()
  const signal = AbortSignal.any([abort, browser.signal, AbortSignal.timeout(signInTimeoutMs)])
  const listener = privateListener<Result>(signal)
  try {
    listener.server.listen(0, host)
    await once(listener.server, 'listening')
    if (signal.aborted) return undefined
    const bound = listener.server.address()
    if (!bound || typeof bound === 'string') throw new Error('ChatGPT loopback unavailable')
    const address = `${host}:${bound.port}`
    const login = begin('http://' + address + callbackPath)
    listener.configure(address, login)
    void openBrowser(new URL(login.authorizationUrl)).catch(() => browser.abort())
    return await listener.completion
  } finally {
    listener.close()
  }
}

/** Runs on the verified member's machine with their own browser. */
export function codexLoopbackSignIn(options: LoopbackOptions) {
  return loopback(options, callbackUri => {
    const login = beginCodexSignIn({ ...options, callbackUri })
    return {
      authorizationUrl: login.authorizationUrl,
      async complete(callback, signal) {
        const grant = await login.complete(callback, signal)
        if (!signal.aborted) return grant
        if (grant && (await grant.disconnect()) !== 'revoked')
          throw new Error('ChatGPT sign-in cleanup unconfirmed')
        return undefined
      },
    }
  })
}

/** Deliver the browser's code to the broker and report its decision on the callback page. */
export async function codexLoopbackAuthorize(
  options: BrowserOptions & Omit<Parameters<typeof beginCodexRunAuthorization>[0], 'callbackUri'>,
  redeem: (payload: string, signal: AbortSignal) => Promise<boolean>,
) {
  return (
    (await loopback(options, callbackUri => {
      const login = beginCodexRunAuthorization({ ...options, callbackUri })
      return {
        authorizationUrl: login.authorizationUrl,
        async complete(callback, signal) {
          const code = await login.complete(callback, signal)
          if (code && !signal.aborted && (await redeem(JSON.stringify(code), signal))) return true
          return undefined
        },
      }
    })) === true
  )
}
