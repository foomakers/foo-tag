import { openSqliteStorage } from '@learnn/storage-sqlite'
import type { EnvironmentItem } from '@learnn/shared'
import { describe, expect, it } from 'vitest'
import {
  listEnvironments,
  saveEnvironment,
  setOrgDefault,
  type EnvironmentsDeps,
} from './environments.js'

const ada = { id: 'g-1', email: 'ada@example.com', name: 'Ada' }
const bob = { id: 'g-2', email: 'bob@example.com', name: 'Bob' }
const eve = { id: 'g-3', email: 'eve@example.com', name: 'Eve' }
const agents = {
  pi: [
    { provider: 'anthropic' as const, models: ['m-1'] },
    { provider: 'openai' as const, models: ['gpt-1'] },
  ],
  'managed-agents': [{ provider: 'anthropic' as const, models: ['m-1'] }],
}
const fields = {
  name: 'Web',
  agent: 'pi' as const,
  provider: 'anthropic' as const,
  model: 'm-1',
  setupScript: 'pnpm install',
  variables: [{ name: 'NODE_ENV', value: 'test' }],
}
const web: EnvironmentItem = { id: 'e-web', ...fields }
const off = { field: 'model' as const, allowed: ['m-1'] }

/** Ada is org admin; Bob is admin of C1; Eve is a member. `gone` is a model no longer allowed. */
async function setup(over: Partial<EnvironmentsDeps['store']> = {}) {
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
  await config.putEnvironment(web)
  const logs: unknown[][] = []
  const deps: EnvironmentsDeps = {
    roles,
    store: { ...config, ...over },
    rules: async () => ({ check: e => (e.model === 'gone' ? off : undefined), agents }),
    findSecret: e =>
      e.variables.some(v => v.name === 'API_TOKEN')
        ? { field: 'variables', variable: 'API_TOKEN', rule: 'name' }
        : undefined,
    logger: { info: (...entry: unknown[]) => void logs.push(entry) },
  }
  const save = (input: unknown, who = ada) => saveEnvironment(deps, who.id, input)
  const makeDefault = (id: unknown, who = ada) => setOrgDefault(deps, who.id, id)
  const state = async () => [
    await config.listEnvironments(),
    await config.getOrgDefaultEnvironment(),
  ]
  return { deps, config, logs, save, makeDefault, state, list: listEnvironments }
}

describe('save environment (AC1)', () => {
  it('creates one under a new id', async () => {
    const { config, save } = await setup()
    const saved = await save({ ...fields, name: 'Api' })
    if (saved.status !== 'saved') throw new Error(saved.status)
    expect(saved.id).not.toBe(web.id)
    expect(await config.getEnvironment(saved.id)).toEqual({
      id: saved.id,
      ...fields,
      name: 'Api',
      network: { level: 'none' },
    })
  })

  it('keeps new and edited Claude Code rows readable without the network field', async () => {
    const { config, save } = await setup()
    const claude = { ...fields, name: 'Claude', agent: 'claude-code' } as const
    const saved = await save(claude)
    if (saved.status !== 'saved') throw new Error(saved.status)
    const item = { ...claude, id: saved.id }
    expect(await config.getEnvironment(saved.id)).toStrictEqual(item)
    await config.putEnvironment({ ...item, network: { level: 'none' } })
    expect(await save({ ...item, network: { level: 'open' } })).toEqual(saved)
    expect(await config.getEnvironment(saved.id)).toStrictEqual(item)
  })

  it('replacing one without network rules leaves it without them', async () => {
    const { config, save } = await setup()
    await config.putEnvironment({ ...web, network: { level: 'open' } })
    expect(await save(web)).toEqual({ status: 'saved', id: web.id })
    expect(await config.getEnvironment(web.id)).toStrictEqual(web)
  })

  it('edits by id, replacing the whole item', async () => {
    const { config, save } = await setup()
    const next = { ...web, name: 'Web 2', effort: 'high', variables: [] }
    expect(await save(next)).toEqual({ status: 'saved', id: web.id })
    expect(await config.listEnvironments()).toEqual([next])
  })

  it.each([0, 45, 240])('saves an auto-stop of %d minutes for pi (#165)', async minutes => {
    const { config, save } = await setup()
    expect(await save({ ...web, autoStopMinutes: minutes })).toMatchObject({ status: 'saved' })
    expect((await config.getEnvironment(web.id))?.autoStopMinutes).toBe(minutes)
  })

  it.each<[string, unknown, object]>([
    ...[-1, 241, 1.5, 'x', ''].map((autoStopMinutes): [string, unknown, object] => [
      `an auto-stop of ${JSON.stringify(autoStopMinutes)}`,
      { ...web, autoStopMinutes },
      { status: 'invalid', field: 'autoStopMinutes' },
    ]),
    [
      'an auto-stop on Managed Agents',
      { ...web, agent: 'managed-agents', autoStopMinutes: 30 },
      { status: 'invalid', field: 'autoStopMinutes' },
    ],
    ['an unknown id', { ...web, id: 'nope' }, { status: 'unknown' }],
    ['a taken name', { ...fields, name: ' WEB ' }, { status: 'name-taken' }],
    ['no name', { ...fields, name: ' ' }, { status: 'invalid', field: 'name' }],
    ['an unknown agent', { ...fields, agent: 'vm' }, { status: 'invalid', field: 'agent' }],
    [
      'a script over the limit',
      { ...fields, setupScript: 'x'.repeat(10_001) },
      { status: 'invalid', field: 'setupScript' },
    ],
    [
      'an invalid variable name',
      { ...fields, variables: [fields.variables[0], { name: '1-A', value: '' }] },
      { status: 'invalid', field: 'variables', index: 1 },
    ],
    [
      'over 50 variables',
      {
        ...fields,
        variables: Array.from({ length: 51 }, (_, i) => ({ name: `V${i}`, value: '' })),
      },
      { status: 'invalid', field: 'variables' },
    ],
    [
      'a domain that is not a name, by position',
      { ...fields, network: { level: 'allowlist', domains: ['github.com', '10.0.0.1'] } },
      { status: 'invalid', field: 'network', index: 1 },
    ],
    [
      'an allowlist with no domains',
      { ...fields, network: { level: 'allowlist', domains: [] } },
      { status: 'invalid', field: 'network' },
    ],
    ['an unknown field', { ...fields, apiKey: 'x' }, { status: 'invalid', field: 'apiKey' }],
    ['no object', 'web', { status: 'invalid' }],
    [
      'a secret-looking variable (AC3)',
      { ...fields, variables: [{ name: 'API_TOKEN', value: 'x' }] },
      { status: 'secret', refusal: { field: 'variables', variable: 'API_TOKEN', rule: 'name' } },
    ],
    [
      'a model the agent cannot use (AC4)',
      { ...fields, name: 'Api', model: 'gone' },
      { status: 'not-allowed', refusal: off },
    ],
  ])('refuses %s, changing nothing', async (_, input, outcome) => {
    const { save, state, logs } = await setup()
    const before = await state()
    expect(await save(input)).toEqual(outcome)
    expect(await state()).toEqual(before)
    expect(logs).toEqual([])
  })

  it.each([
    ['a channel admin', bob],
    ['a member', eve],
  ])('is refused to %s, whatever the values', async (_, who) => {
    const { save, makeDefault, state } = await setup()
    const before = await state()
    for (const input of [web, { ...fields, model: 'gone' }, null])
      expect(await save(input, who)).toEqual({ status: 'org-admin-required' })
    for (const id of [web.id, 'nope'])
      expect(await makeDefault(id, who)).toEqual({ status: 'org-admin-required' })
    expect(await state()).toEqual(before)
  })

  it('logs who and which, never what', async () => {
    const { logs, save, makeDefault } = await setup()
    await save({ ...web, setupScript: 'echo hidden' })
    await makeDefault(web.id)
    expect(logs.map(([entry]) => entry)).toEqual([
      { actor: ada.id, environment: web.id },
      { actor: ada.id, environment: web.id },
    ])
    expect(JSON.stringify(logs)).not.toMatch(/hidden|Web|NODE_ENV/)
  })

  it('a failing store logs nothing', async () => {
    const down = () => Promise.reject(new Error('store down'))
    const { logs, save, makeDefault } = await setup({
      putEnvironment: down,
      setOrgDefaultEnvironment: down,
    })
    await expect(save(web)).rejects.toThrow('store down')
    await expect(makeDefault(web.id)).rejects.toThrow('store down')
    expect(logs).toEqual([])
  })
})

describe('org default environment (AC1)', () => {
  it('is one, replaced by the next choice', async () => {
    const { config, save, makeDefault } = await setup()
    const api = await save({ ...fields, name: 'Api' })
    expect(await makeDefault(web.id)).toEqual({ status: 'saved', id: web.id })
    const id = api.status === 'saved' ? api.id : ''
    expect(await makeDefault(id)).toEqual({ status: 'saved', id })
    expect(await config.getOrgDefaultEnvironment()).toBe(id)
  })

  it.each([['nope'], [undefined], [7]])('refuses %j: no such environment', async id => {
    const { makeDefault, state } = await setup()
    expect(await makeDefault(id)).toEqual({ status: 'unknown' })
    expect((await state())[1]).toBeUndefined()
  })

  it('refuses an environment that is no longer valid', async () => {
    const { config, makeDefault, state } = await setup()
    await config.putEnvironment({ ...web, model: 'gone' })
    expect(await makeDefault(web.id)).toEqual({ status: 'not-allowed', refusal: off })
    expect((await state())[1]).toBeUndefined()
  })
})

describe('list environments', () => {
  it.each([
    ['an org admin', ada, true],
    ['a channel admin', bob, false],
    ['a member', eve, false],
  ])('shows all to %s, editable by an org admin', async (_, who, editable) => {
    const { deps, config, list } = await setup()
    const old = { ...web, id: 'e-old', name: 'Old', model: 'gone' }
    await config.putEnvironment(old)
    await config.setOrgDefaultEnvironment(web.id)
    expect(await list(deps, who.id)).toEqual({
      environments: [
        { ...old, orgDefault: false, invalid: off },
        { ...web, orgDefault: true },
      ],
      agents,
      efforts: ['low', 'medium', 'high'],
      editable,
    })
  })
})
