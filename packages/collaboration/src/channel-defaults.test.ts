import type { EnvironmentItem } from '@learnn/shared'
import { openSqliteStorage } from '@learnn/storage-sqlite'
import { describe, expect, it } from 'vitest'
import {
  listChannelDefaults,
  saveChannelDefaults,
  type ChannelDefaultsDeps,
} from './channel-defaults.js'

const ada = { id: 'g-1', email: 'ada@example.com', name: 'Ada' }
const bob = { id: 'g-2', email: 'bob@example.com', name: 'Bob' }
const eve = { id: 'g-3', email: 'eve@example.com', name: 'Eve' }
const efforts = ['low', 'medium', 'high']
const models = ['claude-a', 'gpt-b']
const allowed = { models, efforts, connectors: ['linear', 'crm'], environments: [] }
const defaults = { model: 'gpt-b', effort: 'low' as const, connectors: ['crm'] }
const full = { channelId: 'C1', ...defaults }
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

/** Ada is org admin; Bob is admin of C1 on Slack; Eve is a member. */
async function setup(over: Partial<ChannelDefaultsDeps> = {}) {
  const { collaboration: roles, config } = openSqliteStorage().ports
  for (const user of [ada, bob, eve]) await roles.consoleIdentity.recordUser(user)
  await roles.orgRoles.seedOrgAdmins([ada.email])
  await roles.orgRoles.claimSeed(ada)
  await roles.identityLinks.link({
    user: { teamId: 'T1', userId: 'U2' },
    generation: 0,
    account: bob,
  })
  await roles.allowlist.add('C1', 'U2', 'admin')
  const logs: unknown[][] = []
  const deps: ChannelDefaultsDeps = {
    roles,
    defaults: config,
    channels: [{ channelId: 'C1', connectors: ['linear', 'crm'] }, { channelId: '-1001' }],
    models,
    environments: { store: config, rules },
    logger: { info: (...entry: unknown[]) => void logs.push(entry) },
    ...over,
  }
  const save = (who: { id: string }, change: unknown) => saveChannelDefaults(deps, who.id, change)
  const list = (who: { id: string }) => listChannelDefaults(deps, who.id)
  return { deps, roles, config, logs, save, list }
}

describe('save channel defaults', () => {
  it.each([
    ['an org admin, in any channel', ada, '-1001'],
    ['the admin of the channel', bob, 'C1'],
  ])('is allowed to %s', async (_, who, channelId) => {
    const { config, save } = await setup()
    expect(await save(who, { channelId, model: 'gpt-b' })).toEqual({ status: 'saved' })
    expect(await config.listChannelDefaults()).toEqual([{ channelId, model: 'gpt-b' }])
  })

  it.each([
    ['a member', eve, 'C1'],
    ['the admin of another channel', bob, '-1001'],
  ])('is refused to %s, whatever the values', async (_, who, channelId) => {
    const { config, logs, save } = await setup()
    for (const model of ['gpt-b', 'gone'])
      expect(await save(who, { channelId, model })).toEqual({ status: 'admin-required' })
    expect(await config.listChannelDefaults()).toEqual([])
    expect(logs).toEqual([])
  })

  it('reads the role at every save: a lost grant refuses the next one', async () => {
    const { roles, config, save } = await setup()
    await save(bob, full)
    await roles.allowlist.remove('C1', 'U2', 'admin')
    expect(await save(bob, { channelId: 'C1' })).toEqual({ status: 'admin-required' })
    expect(await config.getChannelDefaults('C1')).toEqual(full)
  })

  it.each([
    ['a model that is not allowed', { model: 'gone' }],
    ['an unknown effort', { effort: 'max' }],
    ['a Connector not enabled for the channel', { connectors: ['crm', 'stripe'] }],
    ['an unknown field', { token: 'x' }],
  ])('refuses %s with the allowed values, changing nothing', async (_, values) => {
    const { config, logs, save } = await setup()
    await config.putChannelDefaults(full)
    expect(await save(ada, { channelId: 'C1', ...values })).toEqual({
      status: 'not-allowed',
      allowed,
    })
    expect(await config.getChannelDefaults('C1')).toEqual(full)
    expect(logs).toEqual([])
  })

  it.each([{ channelId: 'C9' }, { model: 'gpt-b' }, null, undefined, 'C1'])(
    'refuses %j: no such channel',
    async change => {
      const { config, save } = await setup()
      expect(await save(ada, change)).toEqual({ status: 'unknown' })
      expect(await config.listChannelDefaults()).toEqual([])
    },
  )

  it('clears an absent field and keeps an empty Connector list; the last save wins', async () => {
    const { config, save } = await setup()
    await save(ada, full)
    await save(bob, { channelId: 'C1', connectors: [] })
    expect(await config.getChannelDefaults('C1')).toEqual({ channelId: 'C1', connectors: [] })
  })

  it('logs one line per change: actor, channel and changed fields, never values', async () => {
    const { logs, save } = await setup()
    await save(ada, full)
    await save(bob, { ...full, effort: 'high', connectors: undefined })
    await save(bob, { ...full, effort: 'high', connectors: undefined })
    expect(logs.map(([entry]) => entry)).toEqual([
      { actor: ada.id, channel: 'C1', fields: ['model', 'effort', 'connectors'] },
      { actor: bob.id, channel: 'C1', fields: ['effort', 'connectors'] },
    ])
    expect(JSON.stringify(logs)).not.toMatch(/gpt-b|high|crm/)
  })

  it('a failing store changes and logs nothing', async () => {
    const { deps, config, logs } = await setup()
    const failing = {
      ...config,
      putChannelDefaults: () => Promise.reject(new Error('store down')),
    }
    await expect(saveChannelDefaults({ ...deps, defaults: failing }, ada.id, full)).rejects.toThrow(
      'down',
    )
    expect(await config.getChannelDefaults('C1')).toBeUndefined()
    expect(logs).toEqual([])
  })
})

describe('list channel defaults', () => {
  it.each([
    ['an org admin', ada, [true, true]],
    ['a channel admin', bob, [true, false]],
    ['a member', eve, [false, false]],
  ])('shows every channel to %s, editable where they are admin', async (_, who, editable) => {
    const { config, list } = await setup()
    await config.putChannelDefaults(full)
    expect(await list(who)).toEqual([
      { channelId: 'C1', defaults, allowed, editable: editable[0], staleModel: false },
      {
        channelId: '-1001',
        defaults: {},
        allowed: { ...allowed, connectors: [] },
        editable: editable[1],
        staleModel: false,
      },
    ])
  })

  it('flags a default model no longer allowed and drops a Connector no longer enabled', async () => {
    const { config, list } = await setup()
    await config.putChannelDefaults({ channelId: 'C1', model: 'gone', connectors: ['old', 'crm'] })
    expect((await list(eve))[0]).toMatchObject({
      defaults: { model: 'gone', connectors: ['crm'] },
      staleModel: true,
    })
  })
})

describe('repositories of a channel (AC4, AC5)', () => {
  const installUrl = 'https://github.com/apps/x/installations/new'
  const missing = { problem: 'app-missing', cause: 'not-installed', installUrl } as const
  const repos = ['org/web', 'org/api']
  const channels = [{ channelId: 'C1', repo: 'org/old' }, { channelId: 'C2' }]
  const save = { channelId: 'C1', repos, defaultRepo: 'org/api' }

  it('reads a legacy binding as one allowed repository that is also the default', async () => {
    const { list } = await setup({ channels })
    expect((await list(eve)).map(r => r.defaults)).toEqual([
      { repos: ['org/old'], defaultRepo: 'org/old' },
      {},
    ])
  })

  it('a channel admin saves the list and an optional default; everyone reads them', async () => {
    const { save: put, list, logs } = await setup({ channels })
    expect(await put(bob, save)).toEqual({ status: 'saved' })
    expect((await list(eve))[0]).toMatchObject({
      defaults: { repos, defaultRepo: 'org/api' },
      editable: false,
    })
    expect(logs[0]?.[0]).toMatchObject({ fields: ['repos', 'defaultRepo'] })
    expect(JSON.stringify(logs)).not.toContain('org/api')
    await put(bob, { channelId: 'C1', repos: [] })
    expect((await list(eve))[0]?.defaults).toEqual({ repos: [] })
  })

  it('a member cannot', async () => {
    const { save: put, config } = await setup({ channels })
    expect(await put(eve, save)).toEqual({ status: 'admin-required' })
    expect(await config.listChannelDefaults()).toEqual([])
  })

  it('a save that does not name repositories keeps them', async () => {
    const { save: put, config } = await setup({ channels })
    await put(ada, save)
    await put(ada, { channelId: 'C1', model: 'gpt-b' })
    expect(await config.getChannelDefaults('C1')).toEqual({ ...save, model: 'gpt-b' })
  })

  it('keeps one spelling of a repository named twice', async () => {
    const { save: put, config } = await setup({ channels })
    await put(ada, { channelId: 'C1', repos: ['org/web', 'Org/Web'] })
    expect((await config.getChannelDefaults('C1'))?.repos).toEqual(['org/web'])
  })

  it.each([
    ['a malformed name', { repos: ['web'] }, { status: 'invalid-repository', repo: 'web' }],
    [
      'a default outside the list',
      { repos, defaultRepo: 'org/old' },
      { status: 'invalid-repository', repo: 'org/old' },
    ],
  ])('refuses %s, changing nothing', async (_, values, outcome) => {
    const { save: put, config } = await setup({ channels })
    expect(await put(ada, { channelId: 'C1', ...values })).toEqual(outcome)
    expect(await config.listChannelDefaults()).toEqual([])
  })

  it.each([missing, { problem: 'unavailable' } as const])(
    'refuses a new repository the service cannot reach: %j',
    async problem => {
      const checked: string[] = []
      const access = async (repo: string) => {
        checked.push(repo)
        return repo === 'org/api' ? problem : undefined
      }
      const { save: put, config } = await setup({ channels, access })
      expect(await put(ada, { channelId: 'C1', repos: ['org/old', ...repos] })).toEqual({
        ...{ status: 'repository-refused', repo: 'org/api' },
        ...problem,
      })
      expect(checked).toEqual(repos)
      expect(await config.listChannelDefaults()).toEqual([])
    },
  )
})

describe('channel default environment (#162)', () => {
  async function withEnvironments() {
    const started = await setup()
    await started.config.putEnvironment(environment('e-a', 'Alpha'))
    await started.config.putEnvironment(environment('e-b', 'Beta'))
    await started.config.putEnvironment(environment('e-old', 'Old', 'gone'))
    await started.config.setOrgDefaultEnvironment('e-a')
    return started
  }
  const environments = [
    { id: 'e-a', name: 'Alpha' },
    { id: 'e-b', name: 'Beta' },
  ]

  it('is saved by the channel admin and shown over the org one', async () => {
    const { list, logs, save } = await withEnvironments()
    expect((await list(eve)).map(r => r.environment)).toEqual([
      { level: 'org', id: 'e-a', name: 'Alpha', valid: true },
      { level: 'org', id: 'e-a', name: 'Alpha', valid: true },
    ])
    expect(await save(bob, { channelId: 'C1', environmentId: 'e-b' })).toEqual({ status: 'saved' })
    expect((await list(eve))[0]).toMatchObject({
      defaults: { environmentId: 'e-b' },
      allowed: { environments },
      environment: { level: 'channel', id: 'e-b', name: 'Beta', valid: true },
    })
    expect(logs.map(([entry]) => entry)).toEqual([
      { actor: bob.id, channel: 'C1', fields: ['environmentId'] },
    ])
  })

  it.each(['e-old', 'nope'])('refuses %s, with the ones allowed', async environmentId => {
    const { config, save } = await withEnvironments()
    expect(await save(ada, { channelId: 'C1', environmentId })).toMatchObject({
      status: 'not-allowed',
      allowed: { environments },
    })
    expect(await config.listChannelDefaults()).toEqual([])
  })

  it('stays the effective one once invalid, flagged, with no fallback', async () => {
    const { config, list } = await withEnvironments()
    await config.putChannelDefaults({ channelId: 'C1', environmentId: 'e-old' })
    expect((await list(eve))[0]).toMatchObject({
      defaults: { environmentId: 'e-old' },
      environment: { level: 'channel', id: 'e-old', name: 'Old', valid: false },
    })
  })
})
