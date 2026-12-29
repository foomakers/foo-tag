import { generateKeyPairSync } from 'node:crypto'
import { afterEach, expect, it, vi } from 'vitest'
import {
  boundChannel,
  FakeConversationPublisher,
  makeChannelMessage,
  makeTestConfig,
} from '@learnn/shared/test-utils'
import { recordingProgress } from '@learnn/slack/test-utils'
import { openTestDb, sqlitePorts } from '@learnn/storage-sqlite'
import { handler } from '../worker.js'

const publisher = new FakeConversationPublisher()
let boot: { config: ReturnType<typeof makeTestConfig>; ports: ReturnType<typeof sqlitePorts> }
vi.mock('../bootstrap.js', () => ({
  createBootstrap: () => async () => boot,
  ssmSecrets: () => ({}),
}))
vi.mock('@learnn/slack', async original => ({
  ...(await original<typeof import('@learnn/slack')>()),
  createSlackWebClients: () => ({ publisher, progress: recordingProgress().progress }),
}))

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

it('loads worker skill snapshots with the bound repository App read grant', async () => {
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  })
  const base = makeTestConfig()
  const binding = { ...boundChannel(base), allowlist: ['U_HUMAN'] }
  const config = makeTestConfig({ channels: [binding], github: { app: { id: '123', privateKey } } })
  const db = openTestDb()
  boot = { config, ports: sqlitePorts(db) }
  vi.stubEnv('QUEUE_URL', 'https://sqs.us-east-1.amazonaws.com/000000000000/test.fifo')
  vi.stubEnv('RUNNER_QUEUE_URL', undefined)
  let mint: unknown
  const reads: { path: string; auth: string | null }[] = []
  const prefix = '/repos/' + binding.repo
  const permissions = { contents: 'read', issues: 'read' }
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    const { pathname } = new URL(request.url)
    if (pathname === prefix + '/installation') return Response.json({ id: 17 })
    if (pathname === '/app/installations/17/access_tokens') {
      mint = await request.json()
      return Response.json(
        {
          token: 'worker-read',
          expires_at: new Date(Date.now() + 60 * 60_000).toISOString(),
          permissions,
        },
        { status: 201 },
      )
    }
    if (pathname.startsWith(prefix)) {
      reads.push({ path: pathname, auth: request.headers.get('authorization') })
      if (pathname === prefix) return Response.json({ default_branch: 'main' })
      if (pathname === prefix + '/commits/main') return Response.json({ sha: 'a'.repeat(40) })
      if (pathname.endsWith('/.agents/skills'))
        return Response.json([{ type: 'dir', name: 'refine' }])
      if (pathname.endsWith('/SKILL.md')) {
        return new Response('---\nname: refine\ndescription: refine a story\n---\n')
      }
    }
    return Response.json({}, { status: 404 })
  })

  try {
    const message = makeChannelMessage({
      channelId: binding.channelId,
      userId: 'U_HUMAN',
      text: 'skills',
    })
    const body = JSON.stringify({ kind: 'message', source: 'app_mention', message })
    await handler(
      { Records: [{ body }] } as never,
      { getRemainingTimeInMillis: () => 600_000 } as never,
    )
    expect(mint).toEqual({ repositories: [binding.repo.split('/')[1]], permissions })
    expect(reads.map(read => read.path)).toContain(
      prefix + '/contents/.agents/skills/refine/SKILL.md',
    )
    expect(reads.every(read => read.auth === 'Bearer worker-read')).toBe(true)
    expect(publisher.replies.at(-1)?.text).toContain('refine')
  } finally {
    db.close()
  }
})
