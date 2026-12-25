import { expect, it } from 'vitest'
import type { Marketplace, PluginScope } from '@learnn/shared'
import { openSqliteStorage } from '@learnn/storage-sqlite'
import type { SkillFile } from '../repository-workspace/marketplace.js'
import { ManagedAgentsSessionError, SkillRefusedError, type SkillsApi } from './sdk.js'
import { syncPluginSkills, type SkillSyncDeps } from './skill-sync.js'

const repo = 'acme/skills'
const [A, B] = ['a'.repeat(40), 'b'.repeat(40)] as [string, string]
const skill = (name: string, managed?: { skillId: string; version?: string }) => ({
  ...{ name, description: name, dir: `p/skills/${name}`, tree: A, connectors: [], levels: [] },
  ...(managed && { managed }),
})

class FakeSkillsApi implements SkillsApi {
  readonly calls: string[] = []
  readonly failures = new Map<string, Error>()
  private count = 0

  private answer(call: string, name: string) {
    this.calls.push(call)
    const failure = this.failures.get(name)
    if (failure) throw failure
    return `v${++this.count}`
  }
  async createSkill(name: string, files: readonly SkillFile[]) {
    const version = this.answer(`create ${name} ${files[0]?.path}`, name)
    return { skillId: `id-${name}`, version }
  }
  async addVersion(skillId: string, name: string) {
    return { version: this.answer(`version ${skillId}`, skillId === 'gone' ? 'gone' : name) }
  }
}

async function setup(plugins: Record<string, [PluginScope, ReturnType<typeof skill>[]]>) {
  const store = openSqliteStorage().ports.config
  const marketplace: Marketplace = {
    ...{ repo, commit: A, revision: 1 },
    plugins: Object.entries(plugins).map(([name, [, skills]]) => ({ name, skills, errors: [] })),
  }
  await store.putMarketplace(marketplace)
  for (const [plugin, [scope]] of Object.entries(plugins))
    await store.putPluginEnablement({ repo, plugin, scope })
  const api = new FakeSkillsApi()
  const reads: string[] = []
  const filesAt = async (from: string, commit: string) => async (dir: string) => {
    reads.push(`${from}@${commit}:${dir}`)
    return [{ path: 'SKILL.md', content: Buffer.from(dir) }]
  }
  const waits: number[] = []
  const retry = { sleep: async (ms: number) => void waits.push(ms), random: () => 0, now: () => 0 }
  const sync = (over: Partial<SkillSyncDeps> = {}) =>
    syncPluginSkills({ store, api, filesAt, retry, ...over }, repo)
  const stored = async () =>
    (await store.getMarketplace(repo))!.plugins.flatMap(p =>
      p.skills.map(({ name, managed, refused }) => ({ name, managed, refused })),
    )
  return { store, api, reads, waits, filesAt, sync, stored, marketplace }
}

it('registers the skills of the plugins that are on, one version for the pin, once', async () => {
  const { api, reads, sync, stored } = await setup({
    on: ['all', [skill('new'), skill('known', { skillId: 'id-known' })]],
    some: [['C1'], [skill('here', { skillId: 'id-here', version: 'v0' })]],
    off: ['off', [skill('idle')]],
  })
  await sync()
  await sync()
  expect(api.calls).toEqual(['create new SKILL.md', 'version id-known'])
  expect(reads).toEqual([`${repo}@${A}:p/skills/new`, `${repo}@${A}:p/skills/known`])
  expect(await stored()).toEqual([
    { name: 'new', managed: { skillId: 'id-new', version: 'v1' } },
    { name: 'known', managed: { skillId: 'id-known', version: 'v2' } },
    { name: 'here', managed: { skillId: 'id-here', version: 'v0' } },
    { name: 'idle' },
  ])
})

it('flags a refused skill only, and clears the flag once it is accepted', async () => {
  const { api, sync, stored } = await setup({ on: ['all', [skill('Bad'), skill('good')]] })
  api.failures.set('Bad', new SkillRefusedError(400, 'HTTP 400: name'))
  await sync()
  expect(await stored()).toEqual([
    { name: 'Bad', refused: 'HTTP 400: name' },
    { name: 'good', managed: { skillId: 'id-good', version: 'v1' } },
  ])
  api.failures.clear()
  await sync()
  expect((await stored())[0]).toEqual({
    name: 'Bad',
    managed: { skillId: 'id-Bad', version: 'v2' },
  })
})

it('creates the skill again when it was deleted at Anthropic', async () => {
  const { api, sync, stored } = await setup({ on: ['all', [skill('x', { skillId: 'gone' })]] })
  api.failures.set('gone', new SkillRefusedError(404, 'HTTP 404'))
  await sync()
  expect(await stored()).toEqual([{ name: 'x', managed: { skillId: 'id-x', version: 'v1' } }])
})

it('fails on an outage to be tried again, keeping what it registered', async () => {
  const { api, sync, stored } = await setup({ on: ['all', [skill('first'), skill('second')]] })
  api.failures.set('second', new ManagedAgentsSessionError('down', 529))
  await expect(sync()).rejects.toThrow('down')
  api.failures.clear()
  await sync()
  expect(api.calls.filter(c => c.startsWith('create first'))).toHaveLength(1)
  expect((await stored()).every(s => s.managed?.version)).toBe(true)
})

/** Fails the first `times` calls. */
function flaky<A extends unknown[], R>(times: number, error: Error, fn: (...args: A) => R) {
  return async (...args: A) => {
    if (times-- > 0) throw error
    return fn(...args)
  }
}

it.each([429, 503, 529])('rides out a %i of the Skills API in the same run', async status => {
  const { api, waits, sync, stored } = await setup({ on: ['all', [skill('a'), skill('b')]] })
  const down = new ManagedAgentsSessionError('down', status)
  api.createSkill = flaky(2, down, api.createSkill.bind(api))
  await sync()
  expect((await stored()).map(s => s.managed?.version)).toEqual(['v1', 'v2'])
  expect(waits).toHaveLength(2)
})

it('rides out failed GitHub reads in the same run', async () => {
  const { filesAt, waits, sync, stored } = await setup({ on: ['all', [skill('a')]] })
  const down = new Error('Cannot read the marketplace')
  const read = async (from: string, commit: string) =>
    flaky(1, down, await filesAt(from, commit))
  await sync({ filesAt: flaky(1, down, read) })
  expect((await stored())[0]?.managed?.version).toBe('v1')
  expect(waits).toHaveLength(2)
})

it('waits over a minute-long rate limit before giving up, and never on a refused key', async () => {
  const { api, waits, sync } = await setup({ on: ['all', [skill('a')]] })
  api.failures.set('a', new ManagedAgentsSessionError('unauthorized', 401))
  await expect(sync()).rejects.toThrow('unauthorized')
  expect(waits).toEqual([])
  api.failures.set('a', new ManagedAgentsSessionError('limited', 429))
  await expect(sync()).rejects.toThrow('limited')
  expect(waits.reduce((sum, ms) => sum + ms, 0)).toBeGreaterThanOrEqual(60_000)
})

it('stops when the pin moves: its version never lands on the newer commit', async () => {
  const { store, api, stored, marketplace } = await setup({ on: ['all', [skill('a'), skill('b')]] })
  const filesAt = async () => async () => {
    await store.putMarketplace({ ...marketplace, commit: B, revision: 2 })
    return [{ path: 'SKILL.md', content: Buffer.from('x') }]
  }
  await syncPluginSkills({ store, api, filesAt }, repo)
  expect(api.calls).toEqual(['create a SKILL.md'])
  expect((await stored()).map(s => s.managed)).toEqual([undefined, undefined])
})

it('does nothing for a marketplace that is not there', async () => {
  const { store, api } = await setup({})
  await syncPluginSkills({ store, api, filesAt: async () => async () => [] }, 'x/y')
  expect(api.calls).toEqual([])
})
