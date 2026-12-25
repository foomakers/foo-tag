import { expect, it, onTestFinished } from 'vitest'
import type { SQSEvent } from 'aws-lambda'
import { FakeInstallationTokenProvider } from '@learnn/connectors/test-utils'
import { fakeGitHubRepository } from '@learnn/execution/test-utils'
import type { FetchLike } from '@learnn/execution'
import { makeTestConfig } from '@learnn/shared/test-utils'
import { openTestDb, sqlitePorts } from '@learnn/storage-sqlite'
import { pluginSyncer } from '../plugin-sync.js'
import { pluginSync } from '../lambda/queue.js'
import { createWorker, type WorkerCore } from '../lambda/worker.js'

const repo = 'acme/skills'
const commit = 'a'.repeat(40)
const dir = 'p/skills/notes'
const managedEnv = { ANTHROPIC_AGENT_ID: 'agent', ANTHROPIC_ENVIRONMENT_ID: 'env' }

async function setup(env: NodeJS.ProcessEnv) {
  const db = openTestDb()
  onTestFinished(() => void db.close())
  const { config: store } = sqlitePorts(db)
  const skill = { name: 'notes', description: 'n', dir, tree: commit, connectors: [], levels: [] }
  await store.putMarketplace({
    ...{ repo, commit, revision: 1, plugins: [{ name: 'flow', skills: [skill], errors: [] }] },
  })
  await store.putPluginEnablement({ repo, plugin: 'flow', scope: 'all' })
  const uploads: { url: string; key: string | undefined; names: string[] }[] = []
  const fetch: FetchLike = async (url, init) => {
    const files = (init?.body as FormData).getAll('files[]') as File[]
    uploads.push({ url, key: init?.headers?.['x-api-key'], names: files.map(f => f.name) })
    const body = { id: 'skill_1', latest_version_id: 'skver_1' }
    return { ok: true, status: 200, json: async () => body, body: null }
  }
  const config = makeTestConfig({ github: { app: { id: '1', privateKey: 'k' } } })
  const github = fakeGitHubRepository(repo, {
    [commit]: { [`${dir}/SKILL.md`]: 'x', [`${dir}/a.sh`]: 'y' },
  })
  const tokens = new FakeInstallationTokenProvider({ ok: true, value: 't' })
  const syncPlugins = pluginSyncer(config, store, {
    ...{ source: tokens, env, fetch, githubFetch: github.fetch },
  })
  const worker = createWorker({ syncPlugins } as unknown as WorkerCore)
  const receive = () =>
    worker({ Records: [{ body: JSON.stringify(pluginSync(repo).message) }] } as SQSEvent, {
      getRemainingTimeInMillis: () => 60_000,
    })
  const managed = async () => (await store.getMarketplace(repo))?.plugins[0]?.skills[0]?.managed
  return { receive, uploads, managed, key: config.anthropic.apiKey }
}

it('the worker uploads the files at the pin and saves the version', async () => {
  const { receive, uploads, managed, key } = await setup(managedEnv)
  await receive()
  expect(uploads).toEqual([
    {
      url: 'https://api.anthropic.com/v1/skills',
      key,
      names: ['notes/SKILL.md', 'notes/a.sh'],
    },
  ])
  expect(await managed()).toEqual({ skillId: 'skill_1', version: 'skver_1' })
})

it('uploads nothing on a deployment without Managed Agents', async () => {
  const { receive, uploads, managed } = await setup({})
  await receive()
  expect(uploads).toEqual([])
  expect(await managed()).toBeUndefined()
})

it('one marketplace is synced one message at a time, and no message is taken for a repeat', () => {
  const [a, b] = [pluginSync('Acme/Skills'), pluginSync(repo)]
  expect(a.groupId).toBe(b.groupId)
  expect(a.deduplicationId).not.toBe(b.deduplicationId)
})
