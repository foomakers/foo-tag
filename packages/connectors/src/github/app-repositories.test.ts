import type { SecretStore } from '@learnn/shared'
import { InMemorySecrets } from '@learnn/shared/test-utils'
import { openSqliteStorage } from '@learnn/storage-sqlite'
import { describe, expect, it, onTestFinished } from 'vitest'
import { appKey, FakeGitHubApp } from '../test-utils/index.js'
import { saveGitHubApp, viewGitHubApp, type GitHubAppAdminDeps } from './app-admin.js'

const key = appKey()
const envKey = appKey()
const installUrl = 'https://github.com/apps/atlante-demo/installations/new'
const catalogo = 'officina-demo/catalogo'
const pagamenti = 'officina-demo/pagamenti'

/** The console over `repos`, one per channel; the App is saved unless `saved` is false. */
async function setup(repos: (string | undefined)[], { saved = true, env = false } = {}) {
  const { ports, close } = openSqliteStorage()
  onTestFinished(() => close())
  for (const [i, repo] of repos.entries())
    await ports.config.putBinding({
      channelId: `C${i}`,
      ...(repo && { repo }),
      allowlist: [],
      admins: [],
    })
  const github = new FakeGitHubApp([
    { id: '81042', name: 'Atlante Demo', slug: 'atlante-demo', keys: { key } },
    { id: '81016', name: 'Levante Demo', slug: 'levante-demo', keys: { envKey } },
  ])
  const secrets = new InMemorySecrets()
  const deps: GitHubAppAdminDeps = {
    config: ports.config,
    secrets,
    environment: env ? { id: '81016', privateKey: envKey.privateKey } : undefined,
    logger: { info() {}, warn() {} },
    fetch: github.fetch,
  }
  if (saved) await saveGitHubApp(deps, 'g-1', { appId: '81042', privateKey: key.privateKey })
  github.calls.length = 0
  return {
    github,
    secrets,
    config: ports.config,
    view: (over: Partial<GitHubAppAdminDeps> = {}) => viewGitHubApp({ ...deps, ...over }),
  }
}

describe('repository access (AC1, AC3)', () => {
  it('shows each verified, blocked and unknown repository on its own', async () => {
    const { github, view } = await setup([
      'o/verified',
      'o/absent',
      'o/suspended',
      'o/permission',
      'o/down',
    ])
    Object.assign(github.repositories, {
      'o/verified': 'installed',
      'o/suspended': 'suspended',
      'o/permission': 'permission-not-granted',
      'o/down': 'down',
    })
    expect(await view()).toEqual({
      source: 'console',
      appId: '81042',
      environmentAppId: undefined,
      name: 'Atlante Demo',
      installUrl,
      repositories: [
        { repo: 'o/absent', status: 'blocked', cause: 'not-installed' },
        { repo: 'o/down', status: 'unknown' },
        { repo: 'o/permission', status: 'blocked', cause: 'permission-not-granted' },
        { repo: 'o/suspended', status: 'blocked', cause: 'suspended' },
        { repo: 'o/verified', status: 'verified' },
      ],
    })
  })

  it('verifies only once both the read and the issue write grants were given', async () => {
    const { github, view } = await setup([catalogo])
    github.repositories[catalogo] = 'installed'
    const asked: unknown[] = []
    const { repositories } = await view({
      fetch: async (input, init) => {
        const request = new Request(input, init)
        if (request.method === 'POST') asked.push(await request.clone().json())
        return github.fetch(request)
      },
    })
    expect(repositories).toEqual([{ repo: catalogo, status: 'verified' }])
    expect(asked).toEqual([
      { repositories: ['catalogo'], permissions: { contents: 'read', issues: 'read' } },
      { repositories: ['catalogo'], permissions: { issues: 'write' } },
    ])
  })

  it('checks a repository bound to several channels once, and skips channels without one', async () => {
    const { github, view } = await setup([catalogo, 'Officina-Demo/Catalogo', undefined, pagamenti])
    github.repositories[catalogo] = 'installed'
    const { repositories } = await view()
    expect(repositories.map(r => r.repo)).toEqual([catalogo, pagamenti])
    expect(github.calls.filter(c => /catalogo\/installation$/i.test(c))).toHaveLength(2)
  })

  it('checks the repositories a channel may use, whether bound or allowed in its defaults', async () => {
    const { github, view, config } = await setup([catalogo, undefined])
    github.repositories[pagamenti] = 'installed'
    await config.putChannelDefaults({ channelId: 'C1', repos: [pagamenti, catalogo] })
    expect((await view()).repositories).toEqual([
      { repo: catalogo, status: 'blocked', cause: 'not-installed' },
      { repo: pagamenti, status: 'verified' },
    ])
  })

  it('verifies a repository after its installation, with no new save', async () => {
    const { github, view } = await setup([catalogo])
    expect((await view()).repositories).toMatchObject([{ status: 'blocked' }])
    github.repositories[catalogo] = 'installed'
    expect((await view()).repositories).toEqual([{ repo: catalogo, status: 'verified' }])
  })

  it('checks the environment App the same way', async () => {
    const { github, view } = await setup([catalogo], { saved: false, env: true })
    github.repositories[catalogo] = 'installed'
    expect(await view()).toMatchObject({
      source: 'environment',
      appId: '81016',
      name: 'Levante Demo',
      repositories: [{ repo: catalogo, status: 'verified' }],
    })
  })

  it('asks nothing when no App is configured', async () => {
    const { github, view } = await setup([catalogo], { saved: false })
    expect(await view()).toMatchObject({ source: null, repositories: [] })
    expect(github.calls).toEqual([])
  })
})

describe('credentials that do not work', () => {
  it.each(['down', 'stalled'] as const)('says unknown while GitHub is %s', async network => {
    const { github, view } = await setup([catalogo])
    github.repositories[catalogo] = 'installed'
    github.network = network
    expect(await view()).toEqual({
      source: 'console',
      appId: '81042',
      environmentAppId: undefined,
      problem: 'unreachable',
      repositories: [{ repo: catalogo, status: 'unknown' }],
    })
  })

  it('says the pair is refused when its key was revoked on GitHub', async () => {
    const { github, view } = await setup([catalogo])
    delete github.apps[0]?.keys['key']
    expect(await view()).toMatchObject({
      problem: 'refused',
      repositories: [{ repo: catalogo, status: 'unknown' }],
    })
  })

  it.each<[string, Pick<SecretStore, 'get'>]>([
    ['is gone', { get: async () => undefined }],
    ['cannot be read', { get: () => Promise.reject(new Error('AccessDenied')) }],
  ])('keeps the console as the source when its key %s', async (_, broken) => {
    const { github, secrets, view } = await setup([catalogo], { env: true })
    github.repositories[catalogo] = 'installed'
    const down = Object.assign(new InMemorySecrets(), broken)
    expect(secrets.names).toHaveLength(1)
    expect(await view({ secrets: down })).toEqual({
      source: 'console',
      appId: '81042',
      environmentAppId: '81016',
      problem: 'unreadable',
      repositories: [{ repo: catalogo, status: 'unknown' }],
    })
    expect(github.calls).toEqual([])
  })
})
