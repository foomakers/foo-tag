import { describe, expect, it } from 'vitest'
import type { EnvironmentItem, LinkConfig, ThreadKey } from '@learnn/shared'
import { openSqliteStorage } from '@learnn/storage-sqlite'
import { issueLink } from './link-command.js'
import { verifyLinkToken } from './link-token.js'
import type { TuneScope } from './thread-settings.js'
import { issueTuneLink } from './tune-command.js'
import { readTune, requestTune, type TuneDeps, type TuneSave } from './tune.js'

const config: LinkConfig = {
  signingKey: 'k'.repeat(32),
  consoleUrl: 'https://console.example',
  ttlMs: 600_000,
}
const START = 1_000
const who = { teamId: 'T1', userId: 'U1', channelId: 'C1', threadTs: '1.0' }
const user = { teamId: 'T1', userId: 'U1' }
const ada = { id: 'g-1', email: 'ada@example.com' }
const scope: TuneScope = {
  models: ['m-org', 'm-2'],
  connectors: ['crm', 'linear'],
  org: { model: 'm-org', effort: 'low' },
  withoutEffort: ['m-2'],
}
const defaults = { model: null, effort: null, connectors: null, environmentId: null }
const environment = (id: string, name: string, model = 'm-1'): EnvironmentItem => ({
  id,
  name,
  agent: 'pi',
  provider: 'anthropic',
  model,
  setupScript: '',
  variables: [],
})
/** `gone` is a model no longer allowed. */
const rules = async () => ({
  check: (e: EnvironmentItem) =>
    e.model === 'gone' ? { field: 'model' as const, allowed: ['m-1'] } : undefined,
})
const refused = { status: 'refused' }

/** U1 wrote `tune` in thread 1.0 of C1; they are allowed there and linked to Ada. */
async function setup({ linked = true, by = who } = {}) {
  const { ports } = openSqliteStorage()
  const { identityLinks, allowlist, threadSettings } = ports.collaboration
  const clock = { now: START }
  const sent: { save: TuneSave; thread: ThreadKey }[] = []
  await allowlist.add('C1', 'U1', 'allowlist')
  if (linked) await identityLinks.link({ user, generation: 0, account: ada })
  const deps: TuneDeps = {
    links: identityLinks,
    allowlist,
    threads: threadSettings,
    channels: ports.config,
    environments: { store: ports.config, rules },
    config,
    now: () => clock.now,
    scopeOf: channelId => (channelId === 'C1' ? scope : undefined),
  }
  const issue = { store: identityLinks, config, now: () => START }
  const token = (await issueTuneLink(issue, by))?.split('#')[1] ?? ''
  const read = (t = token, accountId = ada.id) => readTune(deps, t, accountId)
  const save = (values: unknown, t = token, accountId = ada.id) =>
    requestTune(
      { ...deps, handOff: async (save, thread) => void sent.push({ save, thread }) },
      t,
      accountId,
      values,
    )
  const stores = { identityLinks, allowlist, threadSettings, channelDefaults: ports.config }
  return { deps, issue, clock, sent, token, read, save, ...stores }
}

type Started = Awaited<ReturnType<typeof setup>>

describe('Tune view (AC2)', () => {
  it('shows the channel default over the org one, and the thread override over both', async () => {
    const { read, threadSettings, channelDefaults } = await setup()
    const channel = {
      channelId: 'C1',
      model: 'm-2',
      effort: 'medium',
      connectors: ['crm'],
    } as const
    await channelDefaults.putChannelDefaults({ ...channel, connectors: ['crm'] })
    await threadSettings.setThreadSettings(who, { effort: 'high', connectors: ['linear'] })
    expect(await read()).toMatchObject({
      settings: {
        model: { value: 'm-2', level: 'channel' },
        effort: { value: 'high', level: 'thread' },
        connectors: { value: ['linear'], level: 'thread' },
      },
      defaults: {
        model: { value: 'm-2', level: 'channel' },
        effort: { value: 'medium', level: 'channel' },
        connectors: { value: ['crm'], level: 'channel' },
      },
    })
  })

  it('shows each effective value, its level and what is allowed', async () => {
    const { read, threadSettings } = await setup()
    await threadSettings.setThreadSettings(who, { effort: 'high', connectors: ['crm'] })
    expect(await read()).toEqual({
      status: 'ok',
      settings: {
        model: { value: 'm-org', level: 'org' },
        effort: { value: 'high', level: 'thread' },
        connectors: { value: ['crm'], level: 'thread' },
      },
      defaults: {
        model: { value: 'm-org', level: 'org' },
        effort: { value: 'low', level: 'org' },
        connectors: { value: ['crm', 'linear'], level: 'channel' },
      },
      allowed: {
        models: ['m-org', 'm-2'],
        efforts: ['low', 'medium', 'high'],
        connectors: ['crm', 'linear'],
        withoutEffort: ['m-2'],
        environments: [],
      },
    })
  })

  it('opens again until it expires', async () => {
    const { read, clock } = await setup()
    clock.now = START + config.ttlMs - 1
    expect((await read()).status).toBe('ok')
    expect((await read()).status).toBe('ok')
  })
})

describe('Tune access (AC4)', () => {
  const cases: [string, (s: Started) => unknown, (s: Started) => [string, string]][] = [
    ['a tampered link', () => {}, s => [`${s.token}x`, ada.id]],
    ['no token', () => {}, () => ['', ada.id]],
    ['an expired link', s => (s.clock.now = START + config.ttlMs), s => [s.token, ada.id]],
    ['another account', () => {}, s => [s.token, 'g-2']],
    [
      'a member removed from the allowlist',
      s => s.allowlist.remove('C1', 'U1', 'allowlist'),
      s => [s.token, ada.id],
    ],
    [
      'a user unlinked and linked again since',
      async s => {
        await s.identityLinks.unlink(user, 0)
        await s.identityLinks.link({ user, generation: 1, account: ada })
      },
      s => [s.token, ada.id],
    ],
  ]

  it.each(cases)('%s shows and changes nothing', async (_, change, args) => {
    const started = await setup()
    await change(started)
    const [token, accountId] = args(started)
    expect(await started.read(token, accountId)).toEqual(refused)
    expect(await started.save({ ...defaults, model: 'm-2' }, token, accountId)).toEqual(refused)
    expect(started.sent).toEqual([])
  })

  it('refuses an account link, and a channel no longer configured', async () => {
    const other = { ...who, channelId: 'C9' }
    const { deps, issue, read, allowlist, token } = await setup({ by: other })
    await allowlist.add('C9', 'U1', 'allowlist')
    expect(await read()).toEqual(refused)
    expect(await readTune({ ...deps, scopeOf: () => scope }, token, ada.id)).toMatchObject({
      status: 'ok',
    })
    const issued = await issueLink(issue, { ...who, userId: 'U2' })
    expect(await read(issued.kind === 'issued' ? issued.url.split('#')[1] : '')).toEqual(refused)
  })

  it('refuses everything without a signing key', async () => {
    const { deps, token } = await setup()
    expect(await readTune({ ...deps, config: undefined }, token, ada.id)).toEqual(refused)
  })

  it('sends an unlinked requester to the account link, for the same user and thread', async () => {
    const { read, save, sent } = await setup({ linked: false })
    const answers = [await read(), await save(defaults)]
    for (const answer of answers) {
      if (answer.status !== 'unlinked') throw new Error(answer.status)
      const [page, link = ''] = answer.linkUrl.split('#')
      expect(page).toBe('https://console.example/link')
      expect(verifyLinkToken(config.signingKey, link, START)).toMatchObject({ claims: who })
    }
    expect(sent).toEqual([])
  })
})

describe('Tune save (AC3, AC4)', () => {
  it('hands off the allowed values once, with when they were accepted', async () => {
    const { save, sent, token, clock, threadSettings } = await setup()
    clock.now = START + 5
    const values = { ...defaults, model: 'm-2', effort: 'high', connectors: ['crm'] } as const
    expect(await save(values)).toEqual({ status: 'sent' })
    expect(sent).toEqual([
      {
        save: { id: expect.any(String), token, accountId: ada.id, acceptedAt: START + 5, values },
        thread: { teamId: 'T1', channelId: 'C1', threadTs: '1.0' },
      },
    ])
    expect(await threadSettings.getThreadSettings(who)).toEqual({})
    await save(values)
    expect(new Set(sent.map(s => s.save.id)).size).toBe(2)
  })

  it('refuses a value not allowed with the allowed ones, and only to who may see them', async () => {
    const { save, sent } = await setup()
    const bad = { ...defaults, model: 'm-gone' }
    expect(await save(bad)).toEqual({
      status: 'invalid',
      allowed: {
        models: scope.models,
        efforts: ['low', 'medium', 'high'],
        connectors: scope.connectors,
        withoutEffort: scope.withoutEffort,
        environments: [],
      },
    })
    expect(await save(bad, undefined, 'g-2')).toEqual(refused)
    expect(sent).toEqual([])
  })
})

describe('the repository of a thread (AC6)', () => {
  const repos = ['org/web', 'org/api']
  const installUrl = 'https://github.com/apps/x/installations/new'
  const missing = { problem: 'app-missing', cause: 'not-installed', installUrl } as const
  const withRepos = async () => {
    const s = await setup()
    s.deps.repositories = async () => ({ allowed: repos, defaultRepo: 'org/web' })
    return s
  }

  it('is not offered by a channel without repositories', async () => {
    const { read } = await setup()
    expect(await read()).not.toHaveProperty('repository')
  })

  it.each([
    ['nothing chosen', {}, { value: null, locked: false }],
    ['a choice', { repo: 'org/api' }, { value: 'org/api', locked: false }],
    ['none', { repo: '' }, { value: '', locked: false }],
    ['one no longer allowed', { repo: 'org/old' }, { value: null, locked: false }],
  ])('shows %s, the default and the allowed ones', async (_, saved, shown) => {
    const { read, threadSettings } = await withRepos()
    await threadSettings.setThreadSettings(who, saved)
    expect(await read()).toMatchObject({
      repository: { ...shown, defaultRepo: 'org/web', allowed: repos },
    })
  })

  it('shows the one of the sandbox as locked, and refuses another', async () => {
    const { read, save, sent, threadSettings } = await withRepos()
    await threadSettings.lockRepository(who, 'org/api')
    expect(await read()).toMatchObject({ repository: { value: 'org/api', locked: true } })
    for (const repo of ['org/web', '', null])
      expect(await save({ ...defaults, repo })).toEqual({
        ...{ status: 'repository-locked', repo: 'org/api' },
      })
    expect(sent).toEqual([])
    expect(await save({ ...defaults, repo: 'org/api' })).toEqual({ status: 'sent' })
    expect(await save(defaults)).toEqual({ status: 'sent' })
  })

  it.each(['org/api', '', null])('hands off %j', async repo => {
    const { save, sent } = await withRepos()
    expect(await save({ ...defaults, repo })).toEqual({ status: 'sent' })
    expect(sent[0]?.save.values).toEqual({ ...defaults, repo })
  })

  it('refuses one that is not allowed', async () => {
    const { save, sent } = await withRepos()
    expect(await save({ ...defaults, repo: 'org/secret' })).toMatchObject({
      status: 'invalid',
      allowed: { repos },
    })
    expect(sent).toEqual([])
  })

  it('refuses one the service cannot reach', async () => {
    const { deps, save, sent } = await withRepos()
    deps.access = async () => missing
    expect(await save({ ...defaults, repo: 'org/api' })).toEqual({
      ...{ status: 'repository-refused', repo: 'org/api' },
      ...missing,
    })
    expect(sent).toEqual([])
  })
})

describe('Tune environment (#162)', () => {
  async function withEnvironments() {
    const started = await setup()
    const { channelDefaults: config } = started
    await config.putEnvironment(environment('e-a', 'Alpha'))
    await config.putEnvironment(environment('e-b', 'Beta'))
    await config.putEnvironment(environment('e-old', 'Old', 'gone'))
    await config.setOrgDefaultEnvironment('e-a')
    return started
  }
  const alpha = { level: 'org', id: 'e-a', name: 'Alpha', valid: true }

  it('shows the effective one with its level, thread over channel over org', async () => {
    const { read, threadSettings, channelDefaults } = await withEnvironments()
    const environments = [
      { id: 'e-a', name: 'Alpha' },
      { id: 'e-b', name: 'Beta' },
    ]
    expect(await read()).toMatchObject({
      settings: { environment: alpha },
      defaults: { environment: alpha },
      allowed: { environments },
    })
    await channelDefaults.putChannelDefaults({ channelId: 'C1', environmentId: 'e-b' })
    const beta = { level: 'channel', id: 'e-b', name: 'Beta', valid: true }
    expect(await read()).toMatchObject({ settings: { environment: beta } })
    await threadSettings.setThreadSettings(who, { environmentId: 'e-a' })
    expect(await read()).toMatchObject({
      settings: { environment: { ...alpha, level: 'thread' } },
      defaults: { environment: beta },
    })
  })

  it('flags a choice that is no longer valid, with no fallback', async () => {
    const { read, threadSettings } = await withEnvironments()
    await threadSettings.setThreadSettings(who, { environmentId: 'e-old' })
    expect(await read()).toMatchObject({
      settings: { environment: { level: 'thread', id: 'e-old', name: 'Old', valid: false } },
    })
  })

  it('hands off a valid choice and refuses any other', async () => {
    const { save, sent } = await withEnvironments()
    for (const environmentId of ['e-old', 'nope'])
      expect(await save({ ...defaults, environmentId })).toMatchObject({ status: 'invalid' })
    expect(sent).toEqual([])
    expect(await save({ ...defaults, environmentId: 'e-b' })).toEqual({ status: 'sent' })
    expect(sent[0]?.save.values).toEqual({ ...defaults, environmentId: 'e-b' })
  })
})

describe('Tune once a sandbox exists (#163)', () => {
  async function locked(agent: 'pi' | 'managed-agents', effort?: 'high') {
    const started = await setup()
    const { channelDefaults, threadSettings } = started
    await channelDefaults.putChannelDefaults({ channelId: 'C1', effort: 'medium' })
    await channelDefaults.putEnvironment(environment('e-a', 'Alpha'))
    await channelDefaults.putEnvironment(environment('e-b', 'Beta'))
    await threadSettings.lockSandbox(who, { agent, environmentId: 'e-a', model: 'm-old', effort })
    return started
  }
  const same = { ...defaults, environmentId: 'e-a' }

  it('shows what Managed Agents fixed, an unset effort included', async () => {
    const { read } = await locked('managed-agents')
    expect(await read()).toMatchObject({
      settings: {
        model: { value: 'm-old', level: 'thread' },
        effort: { value: undefined, level: 'thread' },
        environment: { id: 'e-a', level: 'thread' },
      },
      locked: { agent: 'managed-agents', environment: 'Alpha', model: 'm-old', effort: null },
    })
  })

  it('shows that pi fixed only the environment', async () => {
    const { read } = await locked('pi')
    const view = await read()
    expect(view).toMatchObject({ settings: { model: { value: 'm-org', level: 'org' } } })
    expect(view).toHaveProperty('locked', { agent: 'pi', environment: 'Alpha' })
  })

  it.each([
    ['the environment', { environmentId: 'e-b' }],
    ['no environment', { environmentId: null }],
    ['the model', { model: 'm-2' }],
    ['the effort', { effort: 'low' }],
  ])('refuses a save that changes %s on Managed Agents, sending nothing', async (_name, change) => {
    const { save, sent } = await locked('managed-agents', 'high')
    const values = { ...same, model: 'm-old', effort: 'high', ...change }
    expect(await save(values)).toEqual({
      status: 'sandbox-locked',
      locked: { agent: 'managed-agents', environment: 'Alpha', model: 'm-old', effort: 'high' },
    })
    expect(sent).toEqual([])
  })

  it('sends the other fields, even when the locked model is no longer allowed', async () => {
    const { save, sent } = await locked('managed-agents', 'high')
    const values = { ...same, model: 'm-old', effort: 'high', connectors: ['crm'] }
    expect(await save(values)).toEqual({ status: 'sent' })
    expect(sent[0]?.save.values).toMatchObject(values)
  })

  it('on pi sends model and effort, and refuses the environment', async () => {
    const { save } = await locked('pi')
    expect(await save({ ...same, model: 'm-2', effort: 'high' })).toEqual({ status: 'sent' })
    expect(await save({ ...same, environmentId: 'e-b' })).toEqual({
      status: 'sandbox-locked',
      locked: { agent: 'pi', environment: 'Alpha' },
    })
  })
})
