import { EnvInstallationTokenProvider, GitHubAppTokenProvider } from '@learnn/connectors'
import { appKey, FakeGitHubApp } from '@learnn/connectors/test-utils'
import { cachedSecrets, SECRET_TTL_MS, type AppConfig } from '@learnn/shared'
import { InMemorySecrets, makeTestConfig } from '@learnn/shared/test-utils'
import { openSqliteStorage } from '@learnn/storage-sqlite'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { githubAccessNotice, repositoryCheckFor } from '../github-access.js'
import { consoleGitHub } from '../github-source.js'

const repo = { owner: 'officina-demo', name: 'catalogo' }
const first = appKey()
const second = appKey()
const envKey = appKey()
const envApp = { app: { id: '81016', privateKey: envKey.privateKey } }

/** The console's store and secrets, and workers that stay warm beside them. */
function setup(github: AppConfig['github'] = envApp) {
  const { ports, close } = openSqliteStorage()
  onTestFinished(() => close())
  const api = new FakeGitHubApp([
    { id: '81042', name: 'Atlante Demo', slug: 'atlante-demo', keys: { first, second } },
    { id: '81016', name: 'Levante Demo', slug: 'levante-demo', keys: { env: envKey } },
  ])
  api.repositories['officina-demo/catalogo'] = 'installed'
  vi.stubGlobal('fetch', api.fetch)
  onTestFinished(() => void vi.unstubAllGlobals())
  const secrets = new InMemorySecrets()
  const store = { ...ports.config }
  const clock = { now: 0 }
  const worker = () => {
    const source = consoleGitHub(
      makeTestConfig({ github }),
      store,
      cachedSecrets(secrets, () => clock.now),
    )
    return {
      source,
      /** The token new work gets, without its count: `ghs_<app id>_<key>`. */
      token: async () => {
        const grant = await (await source()).tokens.token(repo, 'read')
        return grant.ok ? grant.value.replace(/_\d+$/, '') : grant
      },
    }
  }
  let saves = 0
  return {
    api,
    secrets,
    store,
    worker,
    later: (ms: number) => void (clock.now += ms),
    save: async (key: typeof first) => {
      const keyRef = await secrets.put(`github-app/k${++saves}`, key.privateKey)
      const replaced = await store.replaceGitHubApp({ appId: '81042', keyRef })
      if (replaced) await secrets.delete(replaced.keyRef)
    },
    remove: async () => {
      const replaced = await store.replaceGitHubApp(undefined)
      if (replaced) await secrets.delete(replaced.keyRef)
    },
  }
}

describe('credentials in force (AC2, AC4, AC5)', () => {
  it('moves every warm worker from environment to console, through a rotation, and back', async () => {
    const { worker, save, remove } = setup()
    const workers = [worker(), worker()]
    const seen = () => Promise.all(workers.map(w => w.token()))
    expect(await seen()).toEqual(['ghs_81016_env', 'ghs_81016_env'])
    await save(first)
    expect(await seen()).toEqual(['ghs_81042_first', 'ghs_81042_first'])
    await save(second)
    expect(await seen()).toEqual(['ghs_81042_second', 'ghs_81042_second'])
    await remove()
    expect(await seen()).toEqual(['ghs_81016_env', 'ghs_81016_env'])
  })

  it('hands over the console App alone, without the environment tokens', async () => {
    const { worker, save } = setup({ ...envApp, token: 'legacy', issueWriteToken: 'legacy-write' })
    await save(first)
    const { github } = await worker().source()
    expect(github.app?.id).toBe('81042')
    expect(github).not.toHaveProperty('token')
    expect(github).not.toHaveProperty('issueWriteToken')
  })

  it('leaves an environment-only install as it was', async () => {
    const legacy = { token: 'legacy-read' }
    const { worker } = setup(legacy)
    const { github, tokens } = await worker().source()
    expect(github).toEqual(legacy)
    expect(tokens).toBeInstanceOf(EnvInstallationTokenProvider)
    const app = await setup().worker().source()
    expect(app.github).toEqual(envApp)
    expect(app.tokens).toBeInstanceOf(GitHubAppTokenProvider)
  })

  it('reuses a grant until the credentials change', async () => {
    const { worker, save, api } = setup()
    const { token } = worker()
    await save(first)
    await token()
    const calls = api.calls.length
    await token()
    expect(api.calls).toHaveLength(calls)
    await save(second)
    await token()
    expect(api.calls.length).toBeGreaterThan(calls)
  })

  it('lets work already asking finish with the previous credentials', async () => {
    const { worker, save, api } = setup()
    const { token } = worker()
    await save(first)
    const { fetch } = api
    const { promise: held, resolve: release } = Promise.withResolvers<void>()
    const { promise: started, resolve: start } = Promise.withResolvers<void>()
    vi.stubGlobal('fetch', async (...args: Parameters<typeof fetch>) => {
      start()
      await held
      return fetch(...args)
    })
    const running = token()
    await started
    vi.stubGlobal('fetch', fetch)
    await save(second)
    expect(await token()).toBe('ghs_81042_second')
    release()
    expect(await running).toBe('ghs_81042_first')
  })

  it('takes the new key when the old one is deleted between the two reads', async () => {
    const { worker, save, store } = setup()
    await save(first)
    const before = await store.getGitHubApp()
    await save(second)
    const read = store.getGitHubApp
    store.getGitHubApp = async () => {
      store.getGitHubApp = read
      return before
    }
    expect(await worker().token()).toBe('ghs_81042_second')
  })
})

describe('unreadable credentials close access, with no fallback', () => {
  const closed = { ok: false, reason: 'unavailable' }

  it('uses a deleted key for less than 60 seconds', async () => {
    const { worker, save, store, secrets, later, api } = setup()
    const { token, source } = worker()
    await save(first)
    expect(await token()).toBe('ghs_81042_first')
    await secrets.delete((await store.getGitHubApp())?.keyRef ?? '')
    later(SECRET_TTL_MS - 1)
    expect(await token()).toBe('ghs_81042_first')
    later(1)
    const calls = api.calls.length
    expect(await token()).toMatchObject(closed)
    expect(api.calls).toHaveLength(calls)
    const { github } = await source()
    expect(github.app).toBeDefined()
    expect(github).not.toHaveProperty('token')
  })

  it.each(['secrets', 'store'])('closes while the %s cannot be read, then recovers', async what => {
    const { worker, save, secrets, store } = setup({ token: 'legacy-read' })
    await save(first)
    const { token } = worker()
    const read = store.getGitHubApp
    if (what === 'secrets') secrets.failing = true
    else store.getGitHubApp = () => Promise.reject(new Error('down'))
    expect(await token()).toMatchObject(closed)
    secrets.failing = false
    store.getGitHubApp = read
    expect(await token()).toBe('ghs_81042_first')
  })

  it('closes on a worker that has no access to the keys', async () => {
    const { save, store } = setup()
    const source = consoleGitHub(makeTestConfig({ github: envApp }), store, undefined)
    const token = async () => (await source()).tokens.token(repo, 'read')
    expect(await token()).toMatchObject({ ok: true })
    await save(first)
    expect(await token()).toMatchObject(closed)
  })
})

describe('repository checks follow the App in force', () => {
  const name = 'officina-demo/catalogo'

  it('checks nothing without an App, and the console App once saved', async () => {
    const { worker, save, remove, api } = setup({ token: 'legacy-read' })
    const { source } = worker()
    const config = makeTestConfig({ github: { token: 'legacy-read' } })
    const notice = () => githubAccessNotice(config, source)(repo, 'read')
    const check = () => repositoryCheckFor(config, source)(name)
    api.repositories[name] = 'not-installed'
    expect([await notice(), await check(), api.calls]).toEqual([undefined, undefined, []])
    await save(first)
    const installUrl = 'https://github.com/apps/atlante-demo/installations/new'
    expect(await notice()).toContain(installUrl)
    expect(await check()).toEqual({ problem: 'app-missing', cause: 'not-installed', installUrl })
    await remove()
    expect([await notice(), await check()]).toEqual([undefined, undefined])
  })

  it('is unavailable while the saved key cannot be read, never the environment’s answer', async () => {
    const { worker, save, secrets, api } = setup()
    await save(first)
    secrets.failing = true
    const { source } = worker()
    expect(await repositoryCheckFor({ github: envApp }, source)(name)).toEqual({
      problem: 'unavailable',
    })
    expect(api.calls).toEqual([])
  })
})
