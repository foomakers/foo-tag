import { once } from 'node:events'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { beginCodexSignIn, type CodexRegistration } from './codex-sign-in.js'

const host = '127.0.0.1'
const callbackPath = '/auth/callback'
const signInTimeoutMs = 5 * 60_000
type Login = ReturnType<typeof beginCodexSignIn>
type Grant = Awaited<ReturnType<Login['complete']>>

interface LoopbackOptions {
  readonly hostId: string
  readonly openBrowser: (authorizationUrl: URL) => Promise<void>
  readonly fetch: typeof fetch
  readonly signal: AbortSignal
  readonly returning?: CodexRegistration
  readonly nonce?: string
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

function callbackUrl(request: IncomingMessage, hostAndPort: string, login: Login): URL | undefined {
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

async function completeCallback(login: Login, callback: URL, signal: AbortSignal) {
  const grant = await login.complete(callback, signal)
  if (!signal.aborted) return grant
  if (grant && (await grant.disconnect()) !== 'revoked')
    throw new Error('ChatGPT sign-in cleanup unconfirmed')
  return undefined
}

function privateListener(signal: AbortSignal) {
  let finish!: (grant: Grant) => void
  let reject!: (error: Error) => void
  const completion = new Promise<Grant>((resolve, fail) => {
    finish = resolve
    reject = fail
  })
  let login: Login | undefined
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
    void completeCallback(login, callback, signal).then(
      grant => {
        finish(grant)
        reply(response, grant !== undefined)
      },
      () => {
        reject(new Error('ChatGPT sign-in cleanup unconfirmed'))
        reply(response, false)
      },
    )
  })
  signal.addEventListener('abort', onAbort, { once: true })
  return {
    server,
    completion,
    configure(hostAndPort: string, attempt: Login) {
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

/** Runs on the verified member's machine with their own browser. */
export async function codexLoopbackSignIn({
  hostId,
  openBrowser,
  fetch: send,
  signal: abort,
  returning,
  nonce,
}: LoopbackOptions): Promise<Grant> {
  if (abort.aborted) return undefined
  const browser = new AbortController()
  const signal = AbortSignal.any([abort, browser.signal, AbortSignal.timeout(signInTimeoutMs)])
  const listener = privateListener(signal)
  try {
    listener.server.listen(0, host)
    await once(listener.server, 'listening')
    if (signal.aborted) return undefined
    const bound = listener.server.address()
    if (!bound || typeof bound === 'string') throw new Error('ChatGPT loopback unavailable')
    const address = `${host}:${bound.port}`
    const login = beginCodexSignIn({
      callbackUri: 'http://' + address + callbackPath,
      hostId,
      fetch: send,
      ...(returning ? { returning } : {}),
      ...(nonce === undefined ? {} : { nonce }),
    })
    listener.configure(address, login)
    void openBrowser(new URL(login.authorizationUrl)).catch(() => browser.abort())
    return await listener.completion
  } finally {
    listener.close()
  }
}
