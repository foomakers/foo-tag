import { saveGitHubApp } from '@learnn/connectors'
import { appKey, FakeGitHubApp } from '@learnn/connectors/test-utils'
import { recordingLogger } from '@learnn/session/test-utils'
import { InMemorySecrets, makeTestConfig } from '@learnn/shared/test-utils'
import { openTestDb, sqlitePorts } from '@learnn/storage-sqlite'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import type { ComposeOptions } from '../../compose.js'
import { cloneUrlFor } from '../../github-access.js'
import { main } from '../main.js'

const secrets = new InMemorySecrets()
const config = makeTestConfig({ github: { token: 'legacy-read' } })
let ports: ReturnType<typeof sqlitePorts>
const composed: ComposeOptions[] = []
vi.mock('../../lambda/bootstrap.js', () => ({
  createBootstrap: () => async () => ({ config, ports, env: {} }),
  ssmSecrets: () => ({}),
}))
vi.mock('../../lambda/ssm-secrets.js', () => ({
  KEYS_PATH_ENV: 'KEYS_PATH',
  ssmKeys: () => secrets,
}))
vi.mock('../../compose.js', () => ({
  compose: async (...args: [unknown, unknown, unknown, ComposeOptions]) => {
    composed.push(args[3])
    return { jobControl: {} }
  },
}))
vi.mock('../../lambda/runner-aws.js', () => ({ sqsRunQueue: () => ({}) }))
vi.mock('../drain.js', () => ({ dynamoDrainMarkerFromEnv: () => ({ clear: async () => {} }) }))
vi.mock('../stop.js', () => ({ dynamoStopStoreFromEnv: () => ({}) }))
vi.mock('../loop.js', () => ({ runLoop: async () => {} }))

afterEach(() => vi.unstubAllGlobals())

it('clones with the App saved in the console while the runner is up (AC4)', async () => {
  const key = appKey()
  const github = new FakeGitHubApp([
    { id: '81042', name: 'Atlante Demo', slug: 'atlante-demo', keys: { key } },
  ])
  github.repositories['officina-demo/catalogo'] = 'installed'
  vi.stubGlobal('fetch', github.fetch)
  const db = openTestDb()
  onTestFinished(() => void db.close())
  ports = sqlitePorts(db)
  await main({ RUNNER_QUEUE_URL: 'https://sqs.example/runner', KEYS_PATH: '/foo-tag/test/keys' })
  const source = composed[0]?.githubTokens
  if (!source) throw new Error('the runner composed without a credential source')
  const clone = cloneUrlFor(config, source)
  expect(await clone('officina-demo/catalogo')).toContain('x-access-token:legacy-read@')
  const { logger } = recordingLogger()
  await saveGitHubApp({ config: ports.config, secrets, logger }, 'g-1', {
    appId: '81042',
    privateKey: key.privateKey,
  })
  expect(await clone('officina-demo/catalogo')).toContain('x-access-token:ghs_81042_key_')
})
