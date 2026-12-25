import { saveGitHubApp } from '@learnn/connectors'
import { appKey, FakeGitHubApp } from '@learnn/connectors/test-utils'
import { recordingLogger } from '@learnn/session/test-utils'
import {
  FakeConversationPublisher,
  InMemorySecrets,
  makeChannelMessage,
  makeTestConfig,
} from '@learnn/shared/test-utils'
import { recordingProgress } from '@learnn/slack/test-utils'
import { openTestDb, sqlitePorts } from '@learnn/storage-sqlite'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { handler } from '../worker.js'

const publisher = new FakeConversationPublisher()
const secrets = new InMemorySecrets()
let boot: { config: ReturnType<typeof makeTestConfig>; ports: ReturnType<typeof sqlitePorts> }
vi.mock('../bootstrap.js', () => ({
  createBootstrap: () => async () => boot,
  ssmSecrets: () => ({}),
}))
vi.mock('../ssm-secrets.js', () => ({ KEYS_PATH_ENV: 'KEYS_PATH', ssmKeys: () => secrets }))
vi.mock('@learnn/slack', async original => ({
  ...(await original<typeof import('@learnn/slack')>()),
  createSlackWebClients: () => ({ publisher, progress: recordingProgress().progress }),
}))

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

const REPO = 'officina-demo/catalogo'
const prefix = `/repos/${REPO}`

it('loads skills with the App saved in the console, in a container that is already warm', async () => {
  const first = appKey()
  const second = appKey()
  const github = new FakeGitHubApp([
    { id: '81042', name: 'Atlante Demo', slug: 'atlante-demo', keys: { first, second } },
  ])
  github.repositories[REPO] = 'installed'
  let head = 'a'
  github.answer = request => {
    const { pathname } = new URL(request.url)
    if (pathname === prefix) return Response.json({ default_branch: 'main' })
    if (pathname.startsWith(`${prefix}/commits/`)) return Response.json({ sha: head.repeat(40) })
    if (pathname.endsWith('/.agents/skills'))
      return Response.json([{ type: 'dir', name: 'refine' }])
    if (pathname.endsWith('/SKILL.md'))
      return new Response('---\nname: refine\ndescription: refine a story\n---\n')
    return Response.json({}, { status: 404 })
  }
  vi.stubGlobal('fetch', github.fetch)
  vi.stubEnv('QUEUE_URL', 'https://sqs.us-east-1.amazonaws.com/000000000000/test.fifo')
  vi.stubEnv('RUNNER_QUEUE_URL', undefined)
  vi.stubEnv('KEYS_PATH', '/foo-tag/test/keys')
  const db = openTestDb()
  onTestFinished(() => void db.close())
  const channel = { channelId: 'C1', repo: REPO, allowlist: ['U_HUMAN'], admins: [] }
  boot = {
    config: makeTestConfig({ channels: [channel], github: { token: 'legacy-read' } }),
    ports: sqlitePorts(db),
  }
  const { logger } = recordingLogger()
  const save = (key: typeof first) =>
    saveGitHubApp({ config: boot.ports.config, secrets, logger }, 'g-1', {
      appId: '81042',
      privateKey: key.privateKey,
    })
  let n = 0
  /** The credentials the reads of one `skills` message carried. */
  const skills = async () => {
    github.reads.length = 0
    const event = { channelId: 'C1', userId: 'U_HUMAN', text: 'skills', eventId: `E${++n}` }
    const message = makeChannelMessage({ ...event, ts: `1.${n}` })
    const body = JSON.stringify({ kind: 'message', source: 'app_mention', message })
    await handler(
      { Records: [{ body }] } as never,
      { getRemainingTimeInMillis: () => 600_000 } as never,
    )
    expect(publisher.replies.at(-1)?.text).toContain('refine')
    return [...new Set(github.reads.map(r => r.auth?.replace(/_\d+$/, '')))]
  }

  expect(await skills()).toEqual(['Bearer legacy-read'])
  await save(first)
  head = 'b'
  expect(await skills()).toEqual(['Bearer ghs_81042_first'])
  await save(second)
  head = 'c'
  expect(await skills()).toEqual(['Bearer ghs_81042_second'])
})
