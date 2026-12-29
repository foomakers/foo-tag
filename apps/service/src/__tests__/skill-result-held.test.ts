import { afterEach, describe, it, expect, vi } from 'vitest'
import type { InstallationTokenProvider } from '@learnn/connectors'
import { skillPublication } from '../skill-result.js'
import { openDb, sqlitePorts } from '@learnn/storage-sqlite'

const invocation = {
  channelId: 'C',
  repo: 'o/r',
  skill: 'refine',
  input: '#5',
  grants: { connectors: ['github'], levels: ['write'] },
} as never
const output = JSON.stringify({ summary: 'Refined #5', refinedBody: 'body' })
const thread = { teamId: 'T', channelId: 'C', threadTs: '1.0' }

function setup(tokens?: InstallationTokenProvider) {
  const db = openDb(':memory:')
  const posts: string[] = []
  const publisher = {
    publishInThread: async (r: { text: string }) => void posts.push(r.text),
  } as never
  const { publish, late } = skillPublication(
    sqlitePorts(db),
    'o/r',
    tokens && (repo => tokens.token(repo, 'issue-write')),
  )(thread, publisher)
  return { db, posts, publish, late }
}

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe('held refinement (F8)', () => {
  it('hold: run is published and saved now, as held', async () => {
    const { db, posts, publish } = setup()
    await publish(invocation, 'run1', output, { kind: 'hold' })
    expect(posts).toHaveLength(1)
    expect(posts[0]).toContain('held')
    expect(db.prepare('SELECT COUNT(*) c FROM manifests').get()).toMatchObject({ c: 1 })
  })

  it('late: only reports the outcome in the thread, does not republish the run', async () => {
    const { posts, late } = setup()
    await late(invocation, 'run1', output, {
      kind: 'unavailable',
      tracker: 'linear',
      reason: 'Linear is not supported',
    })
    expect(posts).toEqual(['Issue not updated: Linear is not supported.'])
  })
})

it('publishes the refinement with the bound repository App issue-write grant', async () => {
  vi.stubEnv('GITHUB_ISSUES_WRITE_TOKEN', 'legacy-write')
  const requests: Parameters<InstallationTokenProvider['token']>[] = []
  const { db, posts, publish } = setup({
    token: async (repo, use) => {
      requests.push([repo, use])
      return { ok: true, value: 'app-write' }
    },
  })
  const calls: Request[] = []
  const url = 'https://github.com/o/r/issues/5'
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    calls.push(request)
    return Response.json({
      number: 5,
      html_url: url,
      state: 'open',
      body: request.method === 'PATCH' ? 'body' : 'old',
    })
  })
  try {
    await publish(invocation, 'run-app', output, { kind: 'write', tracker: 'github' })
    expect(requests).toEqual([[{ owner: 'o', name: 'r' }, 'issue-write']])
    expect(calls.map(request => [request.method, request.headers.get('authorization')])).toEqual([
      ['GET', 'Bearer app-write'],
      ['PATCH', 'Bearer app-write'],
    ])
    expect(posts[0]).toContain(url)
    expect(posts[0]).not.toContain('app-write')
  } finally {
    db.close()
  }
})
