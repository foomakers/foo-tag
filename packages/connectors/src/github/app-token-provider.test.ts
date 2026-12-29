import { generateKeyPairSync } from 'node:crypto'
import { inspect } from 'node:util'
import { afterEach, describe, expect, it, vi } from 'vitest'

const { privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
})
const repo = { owner: 'org', name: 'project', branch: 'main' }
const installationPath = '/repos/org/project/installation'
const mintPath = '/app/installations/17/access_tokens'
const installUrl = 'https://github.com/apps/learnn-test/installations/new'
const minute = 60_000
const start = Date.UTC(2026, 0, 1)

interface MintBody {
  repositories: string[]
  permissions: Record<string, string>
}

function github(respond?: (request: Request) => Response | undefined) {
  let now = start
  const calls: string[] = []
  const mints: MintBody[] = []
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init)
    const { pathname } = new URL(request.url)
    calls.push(`${request.method} ${pathname}`)
    const overridden = respond?.(request)
    if (overridden) return overridden
    if (request.method === 'GET' && pathname.endsWith('/installation')) {
      return Response.json({ id: 17, suspended_at: null })
    }
    if (request.method === 'GET' && pathname === '/app') {
      return Response.json({ slug: 'learnn-test' })
    }
    if (request.method === 'POST' && pathname === mintPath) {
      const body = (await request.json()) as MintBody
      mints.push(body)
      return Response.json(
        {
          token: `ghs_test_mint_${mints.length}`,
          expires_at: new Date(now + 60 * minute).toISOString(),
          permissions: { ...body.permissions, metadata: 'read' },
        },
        { status: 201 },
      )
    }
    throw new Error(`Unexpected fake GitHub request ${request.method} ${pathname}`)
  }
  return {
    fetch,
    calls,
    mints,
    now: () => now,
    advance: (milliseconds: number) => {
      now += milliseconds
    },
  }
}

async function provider(api = github(), key = privateKey) {
  const { GitHubAppTokenProvider } = await import('./app-token-provider.js')
  return new GitHubAppTokenProvider({
    id: '12345',
    privateKey: key,
    fetch: api.fetch,
    now: api.now,
  })
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('GitHubAppTokenProvider', () => {
  it.each([
    ['read', { contents: 'read', issues: 'read' }],
    ['mount', { contents: 'read' }],
    ['issue-write', { issues: 'write' }],
  ] as const)(
    'scopes a %s token to one repository and the requested permissions',
    async (use, permissions) => {
      const api = github()
      const tokens = await provider(api)

      await expect(tokens.token(repo, use)).resolves.toEqual({ ok: true, value: 'ghs_test_mint_1' })

      expect(api.calls).toEqual([`GET ${installationPath}`, `POST ${mintPath}`])
      expect(api.mints).toEqual([{ repositories: [repo.name], permissions }])
    },
  )

  it('reuses a token across branches and isolates different repositories and uses', async () => {
    const api = github()
    const tokens = await provider(api)

    const first = await tokens.token(repo, 'read')
    expect(await tokens.token({ ...repo, branch: 'dev' }, 'read')).toEqual(first)
    expect(await tokens.token({ ...repo, owner: 'other-org' }, 'read')).toEqual({
      ok: true,
      value: 'ghs_test_mint_2',
    })
    expect(await tokens.token({ ...repo, name: 'other-project' }, 'read')).toEqual({
      ok: true,
      value: 'ghs_test_mint_3',
    })
    expect(await tokens.token(repo, 'issue-write')).toEqual({ ok: true, value: 'ghs_test_mint_4' })
    expect(await tokens.token(repo, 'mount')).toEqual({ ok: true, value: 'ghs_test_mint_5' })
    expect(await tokens.token(repo, 'read')).toEqual(first)
    expect(api.mints).toHaveLength(5)
  })

  it('coalesces concurrent requests for the same repository and use', async () => {
    const api = github()
    const tokens = await provider(api)

    const results = await Promise.all([tokens.token(repo, 'mount'), tokens.token(repo, 'mount')])

    expect(results).toEqual([
      { ok: true, value: 'ghs_test_mint_1' },
      { ok: true, value: 'ghs_test_mint_1' },
    ])
    expect(api.mints).toHaveLength(1)
  })

  it('refreshes a token once it has five minutes left', async () => {
    const api = github()
    const tokens = await provider(api)
    const first = await tokens.token(repo, 'read')

    api.advance(55 * minute - 1)
    expect(await tokens.token(repo, 'read')).toEqual(first)
    expect(api.mints).toHaveLength(1)

    api.advance(1)
    expect(await tokens.token(repo, 'read')).toEqual({ ok: true, value: 'ghs_test_mint_2' })
    expect(api.mints).toHaveLength(2)
  })

  it('provides the installation link for missing repositories and fetches the App slug once', async () => {
    const api = github(request => {
      if (new URL(request.url).pathname.endsWith('/installation')) {
        return Response.json({ message: 'Not Found' }, { status: 404 })
      }
    })
    const tokens = await provider(api)
    const missing = { ok: false, reason: 'app-missing', cause: 'not-installed', installUrl }

    expect(await tokens.token(repo, 'read')).toEqual(missing)
    expect(await tokens.token({ ...repo, name: 'other-project' }, 'mount')).toEqual(missing)
    expect(api.calls.filter(call => call === 'GET /app')).toHaveLength(1)
    expect(api.calls.some(call => call.startsWith('POST'))).toBe(false)
  })

  it('reports a suspended installation without minting', async () => {
    const api = github(request => {
      if (new URL(request.url).pathname === installationPath) {
        return Response.json({ id: 17, suspended_at: '2025-12-20T00:00:00Z' })
      }
    })
    const tokens = await provider(api)

    await expect(tokens.token(repo, 'read')).resolves.toEqual({
      ok: false,
      reason: 'app-missing',
      cause: 'suspended',
      installUrl,
    })
    expect(api.calls.some(call => call.startsWith('POST'))).toBe(false)
  })

  it('reports ungranted permissions when a successful mint confirms reduced scope', async () => {
    const api = github(request => {
      if (new URL(request.url).pathname === mintPath) {
        return Response.json(
          {
            token: 'ghs_test_under_scoped',
            expires_at: new Date(start + 60 * minute).toISOString(),
            permissions: { issues: 'read' },
          },
          { status: 201 },
        )
      }
    })
    const tokens = await provider(api)

    await expect(tokens.token(repo, 'issue-write')).resolves.toEqual({
      ok: false,
      reason: 'app-missing',
      cause: 'permission-not-granted',
      installUrl,
    })
  })

  it('rejects a response granting more than the mount permissions', async () => {
    const api = github(request => {
      if (new URL(request.url).pathname === mintPath) {
        return Response.json(
          {
            token: 'ghs_test_over_scoped',
            expires_at: new Date(start + 60 * minute).toISOString(),
            permissions: { contents: 'read', issues: 'read' },
          },
          { status: 201 },
        )
      }
    })
    const tokens = await provider(api)

    await expect(tokens.token(repo, 'mount')).resolves.toMatchObject({
      ok: false,
      reason: 'unavailable',
    })
  })

  it('names the key variable when the key is malformed', async () => {
    const tokens = await provider(github(), 'test-invalid-key-material')

    const result = await tokens.token(repo, 'read')

    expect(result).toMatchObject({ ok: false, reason: 'unavailable' })
    expect(inspect(result)).toContain('GITHUB_APP_PRIVATE_KEY')
    expect(inspect(result).includes('test-invalid-key-material')).toBe(false)
  })

  it('names both credential variables when GitHub returns 401', async () => {
    const tokens = await provider(github(() => Response.json({}, { status: 401 })))

    const result = await tokens.token(repo, 'read')

    expect(result).toMatchObject({ ok: false, reason: 'unavailable' })
    expect(inspect(result)).toContain('GITHUB_APP_ID')
    expect(inspect(result)).toContain('GITHUB_APP_PRIVATE_KEY')
  })

  it.each(['response', 'network'])('sanitizes a %s failure from minting', async failure => {
    const logs = [
      vi.spyOn(console, 'debug').mockImplementation(() => {}),
      vi.spyOn(console, 'info').mockImplementation(() => {}),
      vi.spyOn(console, 'log').mockImplementation(() => {}),
      vi.spyOn(console, 'warn').mockImplementation(() => {}),
      vi.spyOn(console, 'error').mockImplementation(() => {}),
    ]
    const token = 'ghs_test_secret_from_github'
    let authorization = ''
    const api = github(request => {
      if (new URL(request.url).pathname !== mintPath) return
      authorization = request.headers.get('authorization') ?? ''
      const message = `${authorization}\n${privateKey}\n${token}`
      if (failure === 'network') throw new Error(message)
      return Response.json({ message }, { status: 503 })
    })
    const tokens = await provider(api)

    const result = await tokens.token(repo, 'read')

    expect(result).toMatchObject({ ok: false, reason: 'unavailable' })
    const jwt = authorization.split(' ')[1] ?? ''
    expect(Boolean(jwt)).toBe(true)
    const output = inspect([result, ...logs.flatMap(log => log.mock.calls)])
    for (const secret of [token, privateKey.split('\n')[1]!, jwt]) {
      expect(output.includes(secret)).toBe(false)
    }
  })
})

it.each(['Validation Failed', 'This endpoint has been spammed'])(
  'R179-05 reports an unexplained mint 422 as unavailable (%s)',
  async message => {
    const api = github(request => {
      if (new URL(request.url).pathname === mintPath) {
        return Response.json({ message }, { status: 422 })
      }
    })
    const tokens = await provider(api)
    await expect(tokens.token(repo, 'issue-write')).resolves.toEqual({
      ok: false,
      reason: 'unavailable',
    })
    expect(api.calls).not.toContain('GET /app')
  },
)

it.each([installationPath, mintPath, '/app'])(
  'R179-06 bounds a stalled request to %s and aborts the transport',
  async path => {
    const api = github(request => {
      if (path === '/app' && new URL(request.url).pathname === installationPath) {
        return Response.json({}, { status: 404 })
      }
    })
    let request: Request | undefined
    const { promise: stalled, resolve: release } = Promise.withResolvers<Response>()
    const { promise: started, resolve: markStarted } = Promise.withResolvers<void>()
    const { GitHubAppTokenProvider } = await import('./app-token-provider.js')
    const tokens = new GitHubAppTokenProvider({
      id: '12345',
      privateKey,
      fetch: async (input, init) => {
        if (new URL(String(input)).pathname !== path) return api.fetch(input, init)
        request = new Request(input, init)
        markStarted()
        return stalled
      },
    })
    vi.useFakeTimers()
    try {
      let result: Awaited<ReturnType<typeof tokens.token>> | undefined
      const check = tokens.token(repo, 'read', { recheckInstallation: true })
      void check.then(value => {
        result = value
      })
      await started
      await vi.advanceTimersByTimeAsync(3000)
      expect.soft(result).toEqual({ ok: false, reason: 'unavailable' })
      expect.soft(request?.signal.aborted).toBe(true)
      release(Response.json({}, { status: 500 }))
      await check
    } finally {
      vi.useRealTimers()
    }
  },
)

describe('authenticate (#177)', () => {
  const app = (body: object, status = 200) =>
    github(request =>
      new URL(request.url).pathname === '/app' ? Response.json(body, { status }) : undefined,
    )

  it('names the App the pair belongs to and where to install it', async () => {
    const tokens = await provider(app({ id: 12345, name: 'Learnn Test', slug: 'learnn-test' }))
    expect(await tokens.authenticate()).toEqual({ ok: true, name: 'Learnn Test', installUrl })
  })

  it.each([
    [401, {}, 'refused'],
    [404, {}, 'refused'],
    [403, {}, 'unavailable'],
    [500, {}, 'unavailable'],
    [200, { id: 999, name: 'Another', slug: 'another' }, 'refused'],
    [200, { id: 12345, name: 'Odd', slug: '../evil' }, 'unavailable'],
  ])('answers HTTP %i %j as %s', async (status, body, reason) => {
    const tokens = await provider(app(body, status))
    expect(await tokens.authenticate()).toEqual({ ok: false, reason })
  })

  it('refuses a key it cannot read without asking GitHub', async () => {
    const api = github()
    const tokens = await provider(api, 'test-invalid-key-material')
    expect(await tokens.authenticate()).toEqual({ ok: false, reason: 'unreadable' })
    expect(api.calls).toEqual([])
  })
})
