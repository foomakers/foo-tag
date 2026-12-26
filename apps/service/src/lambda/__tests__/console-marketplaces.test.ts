import { openSession } from '@learnn/collaboration'
import { FakeInstallationTokenProvider } from '@learnn/connectors/test-utils'
import { fakeGitHubRepository, type FakeCommit } from '@learnn/execution/test-utils'
import type { Logger } from '@learnn/shared'
import { makeTestConfig } from '@learnn/shared/test-utils'
import { openSqliteStorage } from '@learnn/storage-sqlite'
import { describe, expect, it } from 'vitest'
import { marketplaceReader } from '../../marketplaces.js'
import { createConsoleApi, type ConsoleDeps } from '../console.js'

const URL_ = 'https://console.example'
const NOW = 1_800_000_000_000
const ada = { id: 'g-1', email: 'ada@example.com', name: 'Ada' }
const bob = { id: 'g-2', email: 'bob@example.com', name: 'Bob' }
const eve = { id: 'g-3', email: 'eve@example.com', name: 'Eve' }
const LIST = 'GET /api/marketplaces'
const ADD = 'POST /api/marketplaces'
const SCOPE = 'PUT /api/marketplaces/plugins'
const PREVIEW = 'POST /api/marketplaces/preview'
const PIN = 'PUT /api/marketplaces/pin'
const repo = 'acme/skills'
const [A, B, C] = ['a', 'b', 'c'].map(c => c.repeat(40)) as [string, string, string]
const TOKEN = 'ghs_secret_token'
const installUrl = 'https://github.com/apps/tag/installations/new'

const skill = (name: string) => `---\nname: ${name}\ndescription: ${name}\n---\n`
/** Each plugin with its skills. */
const market = (plugins: Record<string, string[]>): FakeCommit => ({
  '.claude-plugin/marketplace.json': JSON.stringify({
    name: 'acme',
    owner: { name: 'Acme' },
    plugins: Object.keys(plugins).map(name => ({ name, source: `./plugins/${name}` })),
  }),
  ...Object.fromEntries(
    Object.entries(plugins).flatMap(([plugin, skills]) =>
      skills.map(s => [`plugins/${plugin}/skills/${s}/SKILL.md`, skill(s)]),
    ),
  ),
})

interface Options {
  commits?: Record<string, FakeCommit>
  grant?: ConstructorParameters<typeof FakeInstallationTokenProvider>[0]
  app?: boolean
}

/** Ada is org admin; Bob is channel admin of C1; Eve is a member. */
async function setup({ commits, grant = { ok: true, value: TOKEN }, app = true }: Options = {}) {
  const { collaboration, config } = openSqliteStorage().ports
  const { consoleIdentity, identityLinks, orgRoles, allowlist } = collaboration
  for (const user of [ada, bob, eve]) await consoleIdentity.recordUser(user)
  await orgRoles.seedOrgAdmins([ada.email])
  await orgRoles.claimSeed(ada)
  await identityLinks.link({ user: { teamId: 'T1', userId: 'U2' }, generation: 0, account: bob })
  await allowlist.add('C1', 'U2', 'admin')
  await config.addBinding({ channelId: 'C1', name: 'product', allowlist: [], admins: [] })
  await config.addBinding({ channelId: 'C2', allowlist: [], admins: [] })
  const logs: unknown[] = []
  const log = (...args: unknown[]) => void logs.push(args)
  const github = {
    commits: commits ?? { [A]: market({ notes: ['notes', 'plan'], data: ['sql'] }) },
  }
  const chat = makeTestConfig({ github: app ? { app: { id: '1', privateKey: 'k' } } : {} })
  const tokens = new FakeInstallationTokenProvider(grant)
  const changed: string[] = []
  const read = marketplaceReader(chat, tokens, (url, init) =>
    fakeGitHubRepository(repo, github.commits).fetch(url, init),
  )
  const api = createConsoleApi({
    config: { url: URL_, sessionHours: 8, companyDomain: 'example.com' },
    store: consoleIdentity,
    ...{ orgRoles, allowlist, links: identityLinks, bindings: config },
    now: () => NOW,
    logger: { info: log, warn: log, error: log } as unknown as Logger,
    marketplaces: {
      store: config,
      read,
      changed: async (m: { repo: string }) => void changed.push(m.repo),
    },
  } as unknown as ConsoleDeps)
  const as = async (user?: { id: string }) => {
    const token =
      user && (await openSession(consoleIdentity, user.id, { now: NOW, sessionHours: 8 })).token
    return async (route: string, body?: unknown) => {
      const [method = '', rawPath = ''] = route.split(' ')
      const res = await api({
        rawPath,
        rawQueryString: '',
        headers: { origin: URL_ },
        ...(token && { cookies: [`__Host-footag_session=${token}`] }),
        requestContext: { http: { method } },
        ...(body !== undefined && { body: JSON.stringify(body) }),
      })
      return [res.statusCode, JSON.parse(res.body ?? 'null')]
    }
  }
  /** Publishes a new head. */
  const push = (sha: string, commit: FakeCommit) => {
    github.commits = { ...github.commits, [sha]: commit }
  }
  return { as, admin: await as(ada), config, logs, changed, push }
}

const plugin = (name: string, skills: string[], scope: unknown = 'off') => ({
  ...{ name, scope, errors: [] },
  skills: skills.map(s => ({ name: s })),
})

describe('marketplaces API: add and enable (AC1, AC2)', () => {
  it('adds a repository pinned at its current commit, every plugin off', async () => {
    const { admin, changed } = await setup()
    expect(await admin(ADD, { repo: ' https://github.com/acme/skills.git ' })).toEqual([
      200,
      { status: 'saved', repo, commit: A },
    ])
    expect(await admin(LIST)).toEqual([
      200,
      {
        marketplaces: [
          {
            repo,
            commit: A,
            plugins: [plugin('notes', ['notes', 'plan']), plugin('data', ['sql'])],
          },
        ],
        channels: [
          { id: 'C1', name: 'product', platform: 'Slack' },
          { id: 'C2', platform: 'Slack' },
        ],
      },
    ])
    expect(changed).toEqual([])
    expect(await admin(ADD, { repo: 'Acme/Skills' })).toEqual([409, { error: 'already_added' }])
  })

  it('switches a plugin on for chosen channels, all, and off', async () => {
    const { admin, config, changed } = await setup()
    await admin(ADD, { repo })
    for (const scope of [['C1'], 'all', 'off']) {
      expect(await admin(SCOPE, { repo, plugin: 'notes', scope })).toEqual([
        200,
        { status: 'saved' },
      ])
      expect(await config.listPluginEnablements()).toEqual([{ repo, plugin: 'notes', scope }])
    }
    expect(changed).toEqual([repo, repo])
  })

  it.each([
    ['a plugin it does not list', { plugin: 'nope' }, [404, { error: 'unknown' }]],
    ['another marketplace', { repo: 'x/y' }, [404, { error: 'unknown' }]],
    ['a channel that is not linked', { scope: ['C9'] }, [422, { error: 'unknown_channel' }]],
    ['no channel', { scope: [] }, [400, { error: 'invalid' }]],
    ['an unknown scope', { scope: 'some' }, [400, { error: 'invalid' }]],
  ])('refuses to enable %s', async (_, change, answer) => {
    const { admin, config } = await setup()
    await admin(ADD, { repo })
    expect(await admin(SCOPE, { repo, plugin: 'notes', scope: 'all', ...change })).toEqual(answer)
    expect(await config.listPluginEnablements()).toEqual([])
  })

  it('refuses to enable a plugin whose source the pin does not cover', async () => {
    const files = market({})
    files['.claude-plugin/marketplace.json'] = JSON.stringify({
      ...{ name: 'acme', owner: {} },
      plugins: [{ name: 'far', source: { source: 'github', repo: 'evil/x' } }],
    })
    const { admin } = await setup({ commits: { [A]: files } })
    await admin(ADD, { repo })
    const answer = await admin(SCOPE, { repo, plugin: 'far', scope: 'all' })
    expect(answer).toEqual([422, { error: 'unsupported' }])
  })
})

describe('marketplaces API: add refused', () => {
  const denied = { ok: false, reason: 'app-missing', cause: 'not-installed', installUrl } as const
  it.each([
    ['without a manifest', { commits: { [A]: { 'README.md': 'x' } } }, { error: 'no_manifest' }],
    [
      'with a broken manifest',
      { commits: { [A]: { '.claude-plugin/marketplace.json': '{' } } },
      { error: 'invalid_manifest' },
    ],
    [
      'the App cannot reach',
      { grant: denied },
      { error: 'app_missing', cause: 'not-installed', installUrl },
    ],
    [
      'while GitHub does not answer',
      { grant: { ok: false, reason: 'unavailable' } },
      { error: 'unavailable' },
    ],
    ['without a GitHub App', { app: false }, { error: 'no_app' }],
  ] as [string, Options, object][])('a repository %s', async (_, options, body) => {
    const { admin, config } = await setup(options)
    expect(await admin(ADD, { repo })).toEqual([422, body])
    expect(await config.listMarketplaces()).toEqual([])
  })

  it.each([
    undefined,
    {},
    { repo: 'skills' },
    { repo: 'https://gitlab.com/a/b' },
    { repo: 'a/..' },
  ])('an invalid name: %j', async body => {
    const { admin } = await setup()
    expect(await admin(ADD, body)).toEqual([400, { error: 'invalid' }])
  })
})

describe('marketplaces API: update (AC4)', () => {
  const next = market({ notes: ['notes', 'fresh'], extra: ['x'] })

  async function enabled() {
    const s = await setup()
    await s.admin(ADD, { repo })
    await s.admin(SCOPE, { repo, plugin: 'notes', scope: 'all' })
    await s.admin(SCOPE, { repo, plugin: 'data', scope: ['C1'] })
    s.changed.length = 0
    s.push(B, next)
    return s
  }

  it('a new commit changes nothing until it is pinned', async () => {
    const { admin, config, changed } = await enabled()
    expect((await admin(LIST))[1].marketplaces[0].commit).toBe(A)
    expect(await admin(PREVIEW, { repo })).toEqual([
      200,
      {
        from: A,
        commit: B,
        added: ['extra'],
        dropped: [{ plugin: 'data', on: true }],
        changed: [{ plugin: 'notes', added: ['fresh'], changed: [], dropped: ['plan'] }],
      },
    ])
    expect((await config.getMarketplace(repo))?.commit).toBe(A)
    expect(changed).toEqual([])
  })

  it('pins the previewed commit: a dropped plugin goes off, new ones are off', async () => {
    const { admin, config, changed } = await enabled()
    expect(await admin(PIN, { repo, from: A, commit: B })).toEqual([
      200,
      { status: 'saved', repo, commit: B },
    ])
    expect((await admin(LIST))[1].marketplaces[0].plugins).toEqual([
      plugin('notes', ['notes', 'fresh'], 'all'),
      plugin('extra', ['x']),
    ])
    expect(changed).toEqual([repo])
    // Back at the first commit, what was dropped stays off.
    expect((await admin(PIN, { repo, from: B, commit: A }))[0]).toBe(200)
    expect(await config.listPluginEnablements()).toContainEqual({
      repo,
      plugin: 'data',
      scope: 'off',
    })
  })

  it('shows dropped plugins that are on before the others', async () => {
    const { admin, push } = await setup()
    await admin(ADD, { repo })
    await admin(SCOPE, { repo, plugin: 'data', scope: 'all' })
    push(C, market({}))
    expect((await admin(PREVIEW, { repo }))[1].dropped).toEqual([
      { plugin: 'data', on: true },
      { plugin: 'notes', on: false },
    ])
  })

  it('keeps the custom skill of each skill, not its version', async () => {
    const { admin, config } = await enabled()
    const stored = (await config.getMarketplace(repo))!
    const synced = {
      ...stored,
      revision: stored.revision + 1,
      plugins: stored.plugins.map(p => ({
        ...p,
        skills: p.skills.map(s => ({ ...s, managed: { skillId: `id-${s.name}`, version: 'v1' } })),
      })),
    }
    await config.putMarketplace(synced)
    await admin(PIN, { repo, from: A, commit: B })
    const [notes] = (await config.getMarketplace(repo))!.plugins
    expect(notes?.skills.map(s => [s.name, s.managed])).toEqual([
      ['notes', { skillId: 'id-notes' }],
      ['fresh', undefined],
    ])
  })

  it('accepts a typed commit, and refuses one it cannot read or a stale preview', async () => {
    const { admin, config } = await enabled()
    expect((await admin(PREVIEW, { repo, commit: A }))[1]).toMatchObject({ from: A, commit: A })
    expect(await admin(PREVIEW, { repo, commit: C })).toEqual([422, { error: 'unknown_commit' }])
    for (const commit of ['main', 'B'.repeat(40), undefined])
      expect(await admin(PIN, { repo, from: A, commit })).toEqual([400, { error: 'invalid' }])
    expect(await admin(PIN, { repo, from: C, commit: B })).toEqual([
      409,
      { error: 'changed_meanwhile' },
    ])
    expect(await admin(PREVIEW, { repo: 'x/y' })).toEqual([404, { error: 'unknown' }])
    expect((await config.getMarketplace(repo))?.commit).toBe(A)
  })

  it('refuses a marketplace whose new commit has no manifest: the pin stays', async () => {
    const { admin, config, push } = await enabled()
    push(C, {})
    expect(await admin(PREVIEW, { repo })).toEqual([422, { error: 'no_manifest' }])
    expect((await config.getMarketplace(repo))?.commit).toBe(A)
  })
})

describe('marketplaces API: roles (AC5)', () => {
  const calls: [string, unknown][] = [
    [LIST, undefined],
    [ADD, { repo }],
    [SCOPE, { repo, plugin: 'notes', scope: 'all' }],
    [PREVIEW, { repo }],
    [PIN, { repo, from: A, commit: A }],
  ]
  it.each(calls)(
    '%s is refused to a channel admin, a member and without a session',
    async (route, body) => {
      const { as, config } = await setup()
      for (const user of [bob, eve])
        expect(await (await as(user))(route, body)).toEqual([403, { error: 'org_admin_required' }])
      expect(await (await as())(route, body)).toEqual([401, { error: 'unauthorized' }])
      expect(await config.listMarketplaces()).toEqual([])
    },
  )

  it('logs who changed what, never the grant', async () => {
    const { admin, logs } = await setup()
    await admin(ADD, { repo })
    await admin(SCOPE, { repo, plugin: 'notes', scope: 'all' })
    expect(JSON.stringify(logs)).toContain('g-1')
    expect(JSON.stringify(logs)).not.toContain(TOKEN)
  })
})
