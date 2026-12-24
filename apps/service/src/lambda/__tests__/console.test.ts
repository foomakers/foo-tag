import { describe, expect, it } from 'vitest'
import type { GooglePort } from '@learnn/collaboration'
import type { ConsoleIdentityStore, Logger, StoragePorts } from '@learnn/shared'
import { openSqliteStorage } from '@learnn/storage-sqlite'
import {
  createConsoleApi,
  createConsoleHandler,
  type ConsoleRequest,
  type ConsoleResponse,
} from '../console.js'

const URL_ = 'https://console.example'
const HOUR = 3_600_000
const config = {
  googleClientId: 'client-1',
  googleClientSecret: 'secret-1',
  companyDomain: 'example.com',
  url: URL_,
  sessionHours: 8,
}
const SESSION = '__Host-footag_session'

type Api = (req: ConsoleRequest) => Promise<ConsoleResponse>

/** The browser: keeps cookies as a real jar would and sends `Origin` on POST. */
function browser(api: Api) {
  const jar = new Map<string, string>()
  const send = async (
    method: string,
    path: string,
    headers: Record<string, string> = method === 'POST' ? { origin: URL_ } : {},
  ) => {
    const url = new URL(path, URL_)
    const res = await api({
      rawPath: url.pathname,
      rawQueryString: url.search.slice(1),
      headers,
      ...(jar.size && { cookies: [...jar].map(([k, v]) => `${k}=${v}`) }),
      requestContext: { http: { method } },
    })
    for (const cookie of res.cookies ?? []) {
      const [pair = ''] = cookie.split(';')
      const at = pair.indexOf('=')
      if (/max-age=0(;|$)/i.test(cookie)) jar.delete(pair.slice(0, at))
      else jar.set(pair.slice(0, at), pair.slice(at + 1))
    }
    return res
  }
  return { jar, send }
}

function fixture(over: { claims?: object; store?: Partial<ConsoleIdentityStore> } = {}) {
  const { consoleIdentity: real, orgRoles } = openSqliteStorage().ports.collaboration
  const store: ConsoleIdentityStore = {
    recordUser: u => real.recordUser(u),
    createSession: s => real.createSession(s),
    findSessionUser: (h, now) => real.findSessionUser(h, now),
    deleteSession: h => real.deleteSession(h),
    ...over.store,
  }
  const clock = { now: 1_800_000_000_000 }
  const logs: unknown[] = []
  const log = (...args: unknown[]) => void logs.push(args)
  const pending = { nonce: '' }
  const google: GooglePort = {
    exchangeCode: async ({ code }) => {
      if (code === 'broken') throw new Error('google token exchange: HTTP 500')
      return {
        iss: 'https://accounts.google.com',
        aud: 'client-1',
        exp: clock.now / 1000 + 60,
        nonce: pending.nonce,
        sub: 'g-1',
        email: 'ada@example.com',
        email_verified: true,
        hd: 'example.com',
        name: 'Ada',
        ...over.claims,
      }
    },
  }
  const api = createConsoleApi({
    config,
    store,
    orgRoles,
    google,
    now: () => clock.now,
    logger: { info: log, warn: log, error: log, debug: log } as unknown as Logger,
  })
  const b = browser(api)
  /** Click sign-in, then come back from Google. */
  const signIn = async (path = '/api/auth/start', code = 'code-1') => {
    const start = await b.send('GET', path)
    const google = new URL(start.headers?.['location'] ?? '')
    pending.nonce = google.searchParams.get('nonce') ?? ''
    const state = google.searchParams.get('state') ?? ''
    const callback = await b.send('GET', `/api/auth/callback?state=${state}&code=${code}`)
    return { start, google, state, callback }
  }
  return { ...b, clock, logs, signIn }
}
const location = (r: ConsoleResponse) => r.headers?.['location']

describe('console API: sign-in', () => {
  it('sends the user to Google, then back to the requested page with a session', async () => {
    const f = fixture()
    const { start, google, callback } = await f.signIn('/api/auth/start?return=%2Fcanali%3Fid%3D1')
    expect(start.statusCode).toBe(302)
    expect(google.origin).toBe('https://accounts.google.com')
    expect(callback.statusCode).toBe(302)
    expect(location(callback)).toBe('/canali?id=1')
    const session = await f.send('GET', '/api/session')
    expect(session.statusCode).toBe(200)
    expect(JSON.parse(session.body ?? '')).toEqual({
      user: { email: 'ada@example.com', name: 'Ada' },
    })
  })

  it('protects both cookies; the attempt lives 10 minutes, the session as long as the server one', async () => {
    const { start, callback } = await fixture().signIn()
    const cookies = [...(start.cookies ?? []), ...(callback.cookies ?? [])]
    expect(cookies).toHaveLength(3)
    for (const cookie of cookies) {
      const [pair, ...attributes] = cookie.split(/; ?/)
      expect(pair).toMatch(/^__Host-/)
      expect(attributes).toEqual(
        expect.arrayContaining(['HttpOnly', 'Secure', 'SameSite=Lax', 'Path=/']),
      )
      expect(cookie).not.toMatch(/domain=/i)
    }
    expect(start.cookies?.[0]).toContain('Max-Age=600')
    expect(callback.cookies?.find(c => c.startsWith(SESSION))).toContain(`Max-Age=${8 * 3600}`)
  })

  it('refuses another domain without a session', async () => {
    const f = fixture({ claims: { hd: 'other.com' } })
    const { callback } = await f.signIn()
    expect(location(callback)).toBe('/access-refused')
    expect(f.jar.size).toBe(0)
    expect((await f.send('GET', '/api/session')).statusCode).toBe(401)
  })

  it('offers a retry that keeps the requested page when consent is cancelled or Google fails', async () => {
    for (const answer of ['error=access_denied', 'code=broken']) {
      const f = fixture()
      const start = await f.send('GET', '/api/auth/start?return=%2Fcanali')
      const state = new URL(location(start) ?? '').searchParams.get('state')
      const back = await f.send('GET', `/api/auth/callback?state=${state}&${answer}`)
      expect(back.statusCode).toBe(302)
      expect(location(back)).toBe('/sign-in?error=retry&return=%2Fcanali')
      expect(f.jar.size).toBe(0)
    }
  })

  it('opens no session on a state mismatch, a replayed callback or a garbled attempt', async () => {
    const f = fixture()
    await f.send('GET', '/api/auth/start')
    const mismatch = await f.send('GET', '/api/auth/callback?state=other&code=code-1')
    expect(location(mismatch)).toMatch(/^\/sign-in\?error=retry/)
    expect(f.jar.size).toBe(0)

    const { state } = await f.signIn()
    f.jar.delete(SESSION)
    const replay = await f.send('GET', `/api/auth/callback?state=${state}&code=code-1`)
    expect(location(replay)).toBe('/sign-in?error=retry')
    expect(f.jar.size).toBe(0)

    const start = await f.send('GET', '/api/auth/start')
    const [name = ''] = start.cookies?.[0]?.split('=') ?? []
    for (const garbled of ['', 'x', Buffer.from('{}').toString('base64url'), 'bnVsbA']) {
      f.jar.set(name, garbled)
      const back = await f.send('GET', '/api/auth/callback?code=code-1')
      expect(location(back)).toBe('/sign-in?error=retry')
    }
    expect(f.jar.has(SESSION)).toBe(false)
  })

  it.each([
    'https://evil.example/x',
    '//evil.example',
    '/\\evil.example',
    '/%09/evil.example',
    'javascript:alert(1)',
    '',
  ])('ignores the external return path %j', async path => {
    const { callback } = await fixture().signIn(
      `/api/auth/start?return=${path.includes('%') ? path : encodeURIComponent(path)}`,
    )
    expect(location(callback)).toBe('/')
  })

  it('never redirects off the console through a normalized path', async () => {
    const { callback } = await fixture().signIn(
      `/api/auth/start?return=${encodeURIComponent('/.//evil.example')}`,
    )
    expect(new URL(location(callback) ?? '', URL_).origin).toBe(URL_)
  })
})

describe('console API: session', () => {
  it('answers 401 without a valid session on every other route, known or not', async () => {
    const f = fixture()
    for (const [method, path] of [
      ['GET', '/api/session'],
      ['POST', '/api/auth/sign-out'],
      ['GET', '/api/anything'],
    ] as const) {
      const res = await f.send(method, path)
      expect(res.statusCode, path).toBe(401)
      expect(JSON.parse(res.body ?? '')).toEqual({ error: 'unauthorized' })
    }
    f.jar.set(SESSION, 'forged')
    expect((await f.send('GET', '/api/session')).statusCode).toBe(401)
  })

  it('answers 404 on an unknown route with a session', async () => {
    const f = fixture()
    await f.signIn()
    expect((await f.send('GET', '/api/anything')).statusCode).toBe(404)
  })

  it('stops accepting the session after 8 hours', async () => {
    const f = fixture()
    await f.signIn()
    f.clock.now += 8 * HOUR - 1
    expect((await f.send('GET', '/api/session')).statusCode).toBe(200)
    f.clock.now += 1
    expect((await f.send('GET', '/api/session')).statusCode).toBe(401)
  })

  it('ends the session on the server at sign-out: a copied cookie stops working', async () => {
    const f = fixture()
    await f.signIn()
    const copied = f.jar.get(SESSION) ?? ''
    expect((await f.send('POST', '/api/auth/sign-out')).statusCode).toBe(204)
    expect(f.jar.size).toBe(0)
    f.jar.set(SESSION, copied)
    expect((await f.send('GET', '/api/session')).statusCode).toBe(401)
  })

  it.each([[{ origin: 'https://evil.example' }], [{ origin: 'null' }], [{}]])(
    'refuses a POST with origin %j, keeping the session',
    async headers => {
      const f = fixture()
      await f.signIn()
      const res = await f.send('POST', '/api/auth/sign-out', headers as Record<string, string>)
      expect(res.statusCode).toBe(403)
      expect((await f.send('GET', '/api/session')).statusCode).toBe(200)
    },
  )

  it('signs out only by POST', async () => {
    const f = fixture()
    await f.signIn()
    expect((await f.send('GET', '/api/auth/sign-out')).statusCode).toBe(404)
    expect((await f.send('GET', '/api/session')).statusCode).toBe(200)
  })

  it('is never cached', async () => {
    const f = fixture()
    const { start, callback } = await f.signIn()
    for (const res of [start, callback, await f.send('GET', '/api/session')])
      expect(res.headers?.['cache-control']).toBe('no-store')
  })
})

describe('console API: failures', () => {
  const down = () => Promise.reject(new Error('store down'))

  it('fails closed when the store is down', async () => {
    const f = fixture({ store: { createSession: down, findSessionUser: down } })
    const { callback } = await f.signIn()
    expect(location(callback)).toMatch(/^\/sign-in\?error=retry/)
    expect(f.jar.size).toBe(0)
    f.jar.set(SESSION, 'any')
    const res = await f.send('GET', '/api/session')
    expect(res.statusCode).toBe(503)
    expect(res.body).not.toContain('store down')
  })

  it('does not claim a sign-out the store refused', async () => {
    const f = fixture({ store: { deleteSession: down } })
    await f.signIn()
    expect((await f.send('POST', '/api/auth/sign-out')).statusCode).toBe(503)
    expect((await f.send('GET', '/api/session')).statusCode).toBe(200)
  })

  it('logs the failure, never codes, tokens or secrets', async () => {
    const f = fixture()
    const start = await f.send('GET', '/api/auth/start')
    const attempt = [...f.jar.values()][0] ?? ''
    const state = new URL(location(start) ?? '').searchParams.get('state') ?? ''
    await f.send('GET', `/api/auth/callback?state=${state}&code=broken`)
    const text = JSON.stringify(f.logs, (_, v) => (v instanceof Error ? `${v.stack}` : v))
    expect(text).toContain('HTTP 500')
    for (const secret of ['broken', state, attempt, 'secret-1']) expect(text).not.toContain(secret)
  })
})

describe('console Lambda handler', () => {
  const chat = {
    SLACK_BOT_TOKEN: 'xoxb-1',
    SLACK_APP_TOKEN: 'xapp-1',
    SLACK_SIGNING_SECRET: 'sign',
    SLACK_BOT_USER_ID: 'UBOT',
    SLACK_BOT_NAME: 'tag',
    ANTHROPIC_API_KEY: 'sk-1',
    ANTHROPIC_MODEL: 'claude-x',
  }
  const identity = {
    CONSOLE_GOOGLE_CLIENT_ID: 'client-1',
    CONSOLE_GOOGLE_CLIENT_SECRET: 'secret-1',
    CONSOLE_COMPANY_DOMAIN: 'example.com',
    CONSOLE_URL: URL_,
  }

  it('fails closed until the console is configured, then recovers without a redeploy', async () => {
    let parameter: Record<string, string> = chat
    let reads = 0
    const ports: StoragePorts = openSqliteStorage().ports
    const { send } = browser(
      createConsoleHandler({
        env: { ENV_PARAMETER: '/p/env' },
        secrets: {
          read: async () => {
            reads++
            return JSON.stringify(parameter)
          },
        },
        openPorts: async () => ports,
      }),
    )
    const refused = await send('GET', '/api/auth/start')
    expect(refused.statusCode).toBe(302)
    expect(location(refused)).toBe('/sign-in?error=retry')
    expect((await send('GET', '/api/session')).statusCode).toBe(503)

    parameter = { ...chat, ...identity }
    expect(location(await send('GET', '/api/auth/start'))).toContain('accounts.google.com')
    expect((await send('GET', '/api/session')).statusCode).toBe(401)
    expect(reads).toBe(3)

    parameter = chat
    const cold = await createConsoleHandler({
      env: { ENV_PARAMETER: '/p/env' },
      secrets: { read: async () => JSON.stringify(parameter) },
      openPorts: async () => ports,
    })({
      rawPath: '/api/auth/callback',
      rawQueryString: 'code=code-1',
      headers: {},
      requestContext: { http: { method: 'GET' } },
    })
    expect(location(cold)).toBe('/sign-in?error=retry')
    expect(cold.cookies?.join()).toContain('Max-Age=0')
  })

  it('seeds the org admins at startup, once: a later startup with another list writes nothing', async () => {
    const ports: StoragePorts = openSqliteStorage().ports
    const { orgRoles } = ports.collaboration
    const startup = (admins: string) =>
      browser(
        createConsoleHandler({
          env: { ENV_PARAMETER: '/p/env' },
          secrets: {
            read: async () => JSON.stringify({ ...chat, ...identity, FOO_TAG_ORG_ADMINS: admins }),
          },
          openPorts: async () => ports,
        }),
      ).send('GET', '/api/session')
    expect((await startup('not an email')).statusCode).toBe(503)
    expect((await startup('ada@example.com')).statusCode).toBe(401)
    expect((await startup('ada@example.com,eve@example.com')).statusCode).toBe(401)
    await orgRoles.claimSeed({ id: 'g-3', email: 'eve@example.com' })
    await orgRoles.claimSeed({ id: 'g-1', email: 'ada@example.com' })
    expect(await orgRoles.listOrgAdmins()).toEqual(['g-1'])
  })
})
