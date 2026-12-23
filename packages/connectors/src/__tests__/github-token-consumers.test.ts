import { afterEach, expect, it, vi } from 'vitest'
import { RestGitHubBacklogApi } from '../github-backlog-rest.js'
import { RestGitHubReadApi } from '../github-rest.js'
import type { InstallationTokenProvider } from '../github/clone-source.js'
import { githubIssueProxy } from '../github/refinement.js'
import { writeConnectorsFromEnv } from '../rest-write.js'

const alpha = { owner: 'org', name: 'alpha' }
const beta = { owner: 'org', name: 'beta' }
const unavailable = { ok: false, reason: 'unavailable' } as const

function tokens() {
  const calls: Parameters<InstallationTokenProvider['token']>[] = []
  const token: InstallationTokenProvider['token'] = async (...args) => {
    calls.push(args)
    const [repo, use] = args
    return { ok: true, value: `${repo.name}-${use}-${calls.length}` }
  }
  return { calls, token }
}

function transport(respond: (request: Request) => Response) {
  const calls: Request[] = []
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init)
    calls.push(request)
    return respond(request)
  }
  const auth = () => calls.map(request => request.headers.get('authorization'))
  return { calls, fetch, auth }
}

afterEach(() => vi.unstubAllGlobals())

it('resolves a fresh read grant for each repository and call across code and backlog', async () => {
  const provider = tokens()
  const wire = transport(request => {
    if (request.url.includes('/commits/')) return Response.json({ sha: 'abc' })
    if (request.url.includes('/contents/'))
      return Response.json({ encoding: 'base64', content: 'aGk=' })
    if (request.url.includes('/issues?')) return Response.json([])
    return Response.json({ number: 7, title: 'Bug', state: 'open', html_url: 'issue-7' })
  })
  const opts = { fetch: wire.fetch, token: (repo: typeof alpha) => provider.token(repo, 'read') }
  const code = new RestGitHubReadApi(opts)
  const backlog = new RestGitHubBacklogApi(opts)

  await expect(code.getRemoteHead(alpha)).resolves.toEqual({ ok: true, value: 'abc' })
  await expect(code.readFile(beta, 'README.md')).resolves.toEqual({ ok: true, value: 'hi' })
  await expect(backlog.listIssues(alpha)).resolves.toEqual({ ok: true, value: [] })
  await expect(backlog.getIssue(beta, 7)).resolves.toMatchObject({ ok: true, value: { number: 7 } })
  expect(provider.calls).toEqual([
    [alpha, 'read'],
    [beta, 'read'],
    [alpha, 'read'],
    [beta, 'read'],
  ])
  expect(wire.auth()).toEqual([
    'Bearer alpha-read-1',
    'Bearer beta-read-2',
    'Bearer alpha-read-3',
    'Bearer beta-read-4',
  ])
})

it('uses no network when App authentication is unavailable for code or issue reads', async () => {
  const wire = transport(() => Response.json({ sha: 'abc' }))
  const opts = { fetch: wire.fetch, token: async () => unavailable }
  await expect(new RestGitHubReadApi(opts).getRemoteHead(alpha)).resolves.toMatchObject(unavailable)
  await expect(new RestGitHubBacklogApi(opts).getIssue(alpha, 7)).resolves.toMatchObject(
    unavailable,
  )
  expect(wire.calls).toEqual([])
})

it('refuses an authenticated backlog continuation on another origin', async () => {
  const wire = transport(request =>
    Response.json([], {
      headers: request.url.startsWith('https://api.github.com/')
        ? { Link: '<https://other.invalid/repos/org/alpha/issues?page=2>; rel="next"' }
        : {},
    }),
  )
  const api = new RestGitHubBacklogApi({
    fetch: wire.fetch,
    token: async () => ({ ok: true as const, value: 'alpha-read' }),
  })
  await expect(api.listIssues(alpha)).resolves.toMatchObject(unavailable)
  expect(wire.calls).toHaveLength(1)
  expect(wire.auth()).toEqual(['Bearer alpha-read'])
})

it('scopes issue writes and replay lookups to each operation repository', async () => {
  const provider = tokens()
  const issue = 'https://github.com/org/beta/issues/7'
  const wire = transport(request =>
    Response.json(
      request.method === 'POST'
        ? { html_url: 'https://github.com/org/alpha/issues/1' }
        : [{ body: '<!-- idempotency-key:retry -->', html_url: issue }],
    ),
  )
  const connector = writeConnectorsFromEnv(
    { GITHUB_TOKEN: 'legacy' },
    wire.fetch,
    provider,
  )('issue.create')!

  await connector.execute({
    op: 'issue.create',
    input: { repo: 'org/alpha', title: 'Bug', body: 'Details' },
  })
  await expect(
    connector.reconcile({
      op: 'issue.comment',
      input: { repo: 'org/beta', number: 7, body: 'Details' },
      idempotencyKey: 'retry',
    }),
  ).resolves.toEqual({ outcome: 'succeeded', externalRef: issue })
  expect(provider.calls).toEqual([
    [alpha, 'issue-write'],
    [beta, 'issue-write'],
  ])
  expect(wire.auth()).toEqual(['Bearer alpha-issue-write-1', 'Bearer beta-issue-write-2'])
})

it('leaves write recovery unresolved without an App grant and never uses an env token', async () => {
  const wire = transport(() => Response.json([]))
  const connector = writeConnectorsFromEnv({ GITHUB_TOKEN: 'legacy' }, wire.fetch, {
    token: async () => unavailable,
  })('issue.create')!
  const request = {
    op: 'issue.create',
    input: { repo: 'org/alpha', title: 'Bug', body: 'Details' },
    idempotencyKey: 'retry',
  }

  await expect(connector.execute(request)).rejects.toThrow()
  await expect(connector.reconcile(request)).resolves.toEqual({ outcome: 'unresolved' })
  expect(wire.calls).toEqual([])
})

it.each([
  { GITHUB_APP_ID: '123' },
  { GITHUB_APP_PRIVATE_KEY: 'invalid' },
  { GITHUB_APP_ID: '123', GITHUB_APP_PRIVATE_KEY: 'invalid' },
])(
  'standalone recovery refuses legacy credentials when App configuration is invalid (%j)',
  async app => {
    const wire = transport(() => Response.json([]))
    const connector = writeConnectorsFromEnv(
      { ...app, GITHUB_TOKEN: 'legacy' },
      wire.fetch,
    )('issue.create')
    const result = await connector?.reconcile({
      op: 'issue.create',
      input: { repo: 'org/alpha', body: 'Details' },
      idempotencyKey: 'retry',
    })

    expect(result?.outcome ?? 'unresolved').toBe('unresolved')
    expect(wire.calls).toEqual([])
  },
)

it('resolves an issue-write grant each time the bound refinement is published', async () => {
  const provider = tokens()
  const issue = { number: 7, state: 'open', html_url: 'https://github.com/org/alpha/issues/7' }
  const wire = transport(request =>
    Response.json({ ...issue, body: request.method === 'PATCH' ? 'refined' : 'old' }),
  )
  vi.stubGlobal('fetch', wire.fetch)
  const api = githubIssueProxy('org/alpha', repo => provider.token(repo, 'issue-write'))

  await expect(api.updateIssue(7, 'refined')).resolves.toEqual({ number: 7, url: issue.html_url })
  await expect(api.updateIssue(7, 'refined')).resolves.toEqual({ number: 7, url: issue.html_url })
  expect(provider.calls).toEqual([
    [alpha, 'issue-write'],
    [alpha, 'issue-write'],
  ])
  expect(wire.auth()).toEqual([
    'Bearer alpha-issue-write-1',
    'Bearer alpha-issue-write-1',
    'Bearer alpha-issue-write-2',
    'Bearer alpha-issue-write-2',
  ])
})
