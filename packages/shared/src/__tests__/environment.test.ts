import { describe, expect, it } from 'vitest'
import {
  autoStopMinutesOf,
  environmentItemSchema,
  environmentNameKey,
  environmentSeed,
} from '../environment.js'

const full = {
  id: 'env-1',
  name: 'Pi EC2',
  agent: 'pi',
  provider: 'openai',
  model: 'gpt-x',
  effort: 'low',
  setupScript: 'pnpm install',
  variables: [{ name: 'NODE_ENV', value: 'test' }],
}
const minimal = {
  id: 'env-1',
  name: 'Pi EC2',
  agent: 'managed-agents',
  provider: 'anthropic',
  model: 'claude-x',
}
const variables = (n: number) => Array.from({ length: n }, (_, i) => ({ name: `V${i}`, value: '' }))
const withVariables = (...list: { name: string; value: string }[]) => ({
  ...full,
  variables: list,
})

describe('environmentItemSchema', () => {
  it('accepts a full item', () => {
    expect(environmentItemSchema.parse(full)).toEqual(full)
  })

  it('defaults script and variables', () => {
    expect(environmentItemSchema.parse(minimal)).toEqual({
      ...minimal,
      setupScript: '',
      variables: [],
    })
  })

  it('keeps the network rules; an environment without them has none added (#167)', () => {
    const network = { level: 'allowlist', domains: ['github.com'] }
    expect(environmentItemSchema.parse({ ...full, network })).toStrictEqual({ ...full, network })
    expect(environmentItemSchema.parse(full)).not.toHaveProperty('network')
  })

  it('refuses invalid network rules at the entry', () => {
    const network = { level: 'allowlist', domains: ['github.com', '10.0.0.1'] }
    const result = environmentItemSchema.safeParse({ ...full, network })
    expect(result.error?.issues.map(i => i.path)).toEqual([['network', 'domains', 1]])
  })

  it('trims the name', () => {
    expect(environmentItemSchema.parse({ ...full, name: '  Pi EC2 ' }).name).toBe('Pi EC2')
  })

  it.each([
    ['OpenCode Go', { ...full, provider: 'opencode-go', model: 'glm' }],
    ['name of 80 chars', { ...full, name: 'a'.repeat(80) }],
    ['script of 10000 chars', { ...full, setupScript: 'a'.repeat(10_000) }],
    ['50 variables', { ...full, variables: variables(50) }],
    ['underscore variable name', withVariables({ name: '_a1', value: 'x y' })],
  ])('accepts %s', (_name, doc) => {
    expect(environmentItemSchema.safeParse(doc).success).toBe(true)
  })

  it.each([
    ['script of 10001 chars', { ...full, setupScript: 'a'.repeat(10_001) }],
    ['51 variables', { ...full, variables: variables(51) }],
    ['blank name', { ...full, name: '   ' }],
    ['name over 80', { ...full, name: 'a'.repeat(81) }],
    ['unknown agent', { ...full, agent: 'x' }],
    ['unknown provider', { ...full, provider: 'x' }],
    ['unlisted subscription', { ...full, provider: 'codex' }],
    ['unknown effort', { ...full, effort: 'max' }],
    ['empty model', { ...full, model: '' }],
    ['extra field', { ...full, apiKey: 'k' }],
    ['extra variable field', { ...full, variables: [{ name: 'A', value: '', secret: true }] }],
  ])('refuses %s', (_name, doc) => {
    expect(environmentItemSchema.safeParse(doc).success).toBe(false)
  })

  it.each([
    ['digit-first name', [{ name: '1A', value: '' }], [0, 'name']],
    ['dashed name', [{ name: 'A-B', value: '' }], [0, 'name']],
    ['spaced name', [{ name: 'A B', value: '' }], [0, 'name']],
    ['empty name', [{ name: '', value: '' }], [0, 'name']],
    ['multiline value', [{ name: 'A', value: 'one\ntwo' }], [0, 'value']],
    [
      'second variable',
      [
        { name: 'A', value: '' },
        { name: 'B', value: 'one\r\ntwo' },
      ],
      [1, 'value'],
    ],
    [
      'duplicate name',
      [
        { name: 'A', value: '1' },
        { name: 'A', value: '2' },
      ],
      [1, 'name'],
    ],
  ])('refuses %s at its path', (_name, list, [index, field]) => {
    const result = environmentItemSchema.safeParse(withVariables(...list))
    expect(result.error?.issues.map(i => i.path)).toEqual([['variables', index, field]])
  })

  it.each([
    ['name', { name: 'REFUSED-NAME', value: '' }],
    ['value', { name: 'A', value: 'REFUSED\nVALUE' }],
  ])('never echoes the refused %s', (_name, variable) => {
    const result = environmentItemSchema.safeParse(withVariables(variable))
    expect(result.success).toBe(false)
    expect(JSON.stringify(result.error?.issues)).not.toContain('REFUSED')
  })
})

describe('environmentNameKey', () => {
  it('ignores case and surrounding spaces', () => {
    expect(environmentNameKey(' Pi EC2 ')).toBe(environmentNameKey('pi ec2'))
    expect(environmentNameKey('Pi EC2')).not.toBe(environmentNameKey('Pi EC3'))
  })
})

describe('environmentSeed', () => {
  const pi = {
    id: 'pi',
    name: 'pi',
    agent: 'pi',
    provider: 'anthropic',
    model: 'claude-x',
    setupScript: '',
    variables: [],
  }
  const managed = { ...pi, id: 'managed-agents', name: 'Managed Agents', agent: 'managed-agents' }

  it.each([
    ['docker-pi', pi],
    ['managed-agents', managed],
  ] as const)('%s alone gives one environment, the org default', (provider, environment) => {
    expect(environmentSeed({ provider, channelOverrides: {} }, 'claude-x')).toStrictEqual({
      environments: [environment],
      orgDefault: environment.id,
      channels: [],
    })
  })

  it('gives one environment per agent in use and names the overridden channels', () => {
    const channelOverrides = { C1: 'docker-pi', C2: 'managed-agents', C3: 'docker-pi' } as const
    const seed = environmentSeed({ provider: 'managed-agents', channelOverrides }, 'claude-x')
    expect(seed.orgDefault).toBe('managed-agents')
    expect(seed.environments).toHaveLength(2)
    expect(seed.environments).toEqual(expect.arrayContaining([pi, managed]))
    expect(seed.channels).toStrictEqual([
      { channelId: 'C1', environmentId: 'pi' },
      { channelId: 'C2', environmentId: 'managed-agents' },
      { channelId: 'C3', environmentId: 'pi' },
    ])
  })

  it('gives items that pass the schema', () => {
    const channelOverrides = { C1: 'docker-pi' } as const
    const seed = environmentSeed({ provider: 'managed-agents', channelOverrides }, 'claude-x')
    for (const e of seed.environments) expect(environmentItemSchema.parse(e)).toStrictEqual(e)
  })
})

describe('auto-stop minutes (#165)', () => {
  const pi = {
    ...{ id: 'e1', name: 'Web', agent: 'pi', provider: 'anthropic', model: 'm' },
  }
  it.each([0, 1, 30, 240])('takes %d on pi', autoStopMinutes => {
    expect(environmentItemSchema.parse({ ...pi, autoStopMinutes })).toMatchObject({
      autoStopMinutes,
    })
  })

  it.each([
    [{ ...pi, autoStopMinutes: -1 }],
    [{ ...pi, autoStopMinutes: 241 }],
    [{ ...pi, autoStopMinutes: 1.5 }],
    [{ ...pi, autoStopMinutes: '30' }],
    [{ ...pi, agent: 'managed-agents', autoStopMinutes: 30 }],
  ])('refuses %j, naming the field', item => {
    const { error } = environmentItemSchema.safeParse(item)
    expect(error?.issues.map(i => i.path)).toEqual([['autoStopMinutes']])
  })

  it('is 30 for an environment saved before it existed, and 0 without an environment', () => {
    expect(autoStopMinutesOf(environmentItemSchema.parse(pi))).toBe(30)
    expect(autoStopMinutesOf({ autoStopMinutes: 0 })).toBe(0)
    expect(autoStopMinutesOf(undefined)).toBe(0)
  })
})
