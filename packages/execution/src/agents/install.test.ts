import { expect, it, onTestFinished, vi } from 'vitest'
import { seedPi } from '@learnn/shared'
import { openSqliteStorage } from '@learnn/storage-sqlite'
import {
  disableAgent,
  dispatchAgentBuild,
  finishAgentBuild,
  installAgent,
  listAgents,
  NodeDockerRuntime,
} from '../index.js'
import { dockerAgents } from './catalogue.js'

const id = 'claude-code'
const { image, version, dockerfile } = dockerAgents[id]
const active = { id, image, default: false, state: 'active' } as const
const reported = version + ' (Claude Code)\n'

function configStore() {
  const storage = openSqliteStorage()
  onTestFinished(() => storage.close())
  return storage.ports.config
}

function docker(probe = reported, fail?: string) {
  const calls: { args: readonly string[]; input: string | undefined }[] = []
  const runtime = new NodeDockerRuntime(async (args, input) => {
    calls.push({ args, input })
    if (args[0] === fail) throw new Error('sensitive docker output')
    if (args[0] === 'version') return '29.5.2'
    if (args[0] === 'run') return probe
    if (args[0] === 'build') return ''
    throw new Error('unexpected command')
  })
  return { runtime, calls }
}

it('builds only the pinned stdin recipe and probes the isolated binary before activation', async () => {
  const store = configStore()
  const { runtime, calls } = docker()
  await installAgent(store, id, { runtime })
  expect(await store.getAgent(id)).toEqual(active)
  const [build, check] = calls.filter(call => call.args[0] !== 'version')
  expect(build).toEqual({ args: ['build', '-t', image, '-'], input: dockerfile })
  expect(check?.args.slice(-3)).toEqual([image, 'claude', '--version'])
  expect(check?.args).toEqual(expect.arrayContaining(['run', '--rm', '--read-only']))
  expect(check?.args.join(' ')).toMatch(/--network[ =]none\b/)
  expect(check?.args.join(' ')).not.toMatch(/KEY|TOKEN|--env-file|--mount|--volume/)
})

it('claims once across concurrent installs, ignores active installs and retains the image when off', async () => {
  const store = configStore()
  const { runtime, calls } = docker()
  const install = () => installAgent(store, id, { runtime })
  await Promise.all([install(), install()])
  await install()
  expect(calls.filter(c => c.args[0] === 'build')).toHaveLength(1)
  expect(await disableAgent(store, id)).toBe(true)
  expect(await store.getAgent(id)).toEqual({ ...active, state: 'off' })
  expect(calls.some(c => c.args.includes('rmi'))).toBe(false)
  await install()
  expect(await store.getAgent(id)).toEqual(active)
})

it('cannot turn off or rebuild default pi', async () => {
  const store = configStore()
  await seedPi(store, 'my-pi:1.4.0')
  const pi = await store.getAgent('pi')
  const { runtime, calls } = docker()
  expect(await disableAgent(store, 'pi')).toBe(false)
  await installAgent(store, 'pi', { runtime })
  expect(await store.getAgent('pi')).toEqual(pi)
  expect(calls).toEqual([])
})

it.each([
  ['build error', reported, 'build', /build/i],
  ['failed probe', reported, 'run', /version/i],
  ['prefix-only version', version + '0 (Claude Code)', undefined, /version/i],
  ['wrong version', '2.1.357 (Claude Code)', undefined, /version/i],
] as const)(
  'records a safe reason after %s, then permits retry',
  async (_, output, fail, reason) => {
    const store = configStore()
    const { runtime } = docker(output, fail)
    await installAgent(store, id, { runtime })
    const failed = await store.getAgent(id)
    expect(failed).toMatchObject({ state: 'failed', reason: expect.stringMatching(reason) })
    expect(JSON.stringify(failed)).not.toContain('sensitive')
    await installAgent(store, id, { runtime: docker().runtime })
    expect(await store.getAgent(id)).toEqual(active)
  },
)

it('leaves state unchanged when Docker is unavailable or the store cannot claim', async () => {
  const store = configStore()
  const offline = docker(reported, 'version')
  await expect(installAgent(store, id, { runtime: offline.runtime })).rejects.toThrow()
  expect(await store.getAgent(id)).toBeUndefined()
  const { runtime, calls } = docker()
  const broken = {
    getAgent: store.getAgent,
    putAgent: async () => {
      throw new Error('store')
    },
  }
  await expect(installAgent(broken, id, { runtime })).rejects.toThrow()
  expect([...offline.calls, ...calls].some(c => c.args[0] === 'build')).toBe(false)
})

it('keeps a failed handoff retryable without exposing transport details', async () => {
  const store = configStore()
  const dispatch = async () => {
    throw new Error('sensitive queue address')
  }
  await installAgent(store, id, { dispatch })
  const failed = await store.getAgent(id)
  expect(failed).toMatchObject({
    state: 'failed',
    reason: expect.stringMatching(/runner|dispatch|queue/i),
  })
  expect(JSON.stringify(failed)).not.toContain('sensitive')
  await installAgent(store, id, { dispatch: async () => {} })
  expect(await store.getAgent(id)).toMatchObject({ state: 'installing' })
})

it('only builds the current attempt, even on a delayed delivery after retry', async () => {
  const store = configStore()
  const attempts: string[] = []
  const dispatch = async (attempt: string) => void attempts.push(attempt)
  await installAgent(store, id, { dispatch })
  await installAgent(store, id, { dispatch })
  expect(attempts).toHaveLength(1)
  const first = attempts[0]!
  expect(await store.getAgent(id)).toMatchObject({ state: 'installing', attemptId: first })
  await finishAgentBuild(store, first, docker(reported, 'build').runtime)
  await installAgent(store, id, { dispatch })
  const second = attempts[1]!
  expect(second).not.toBe(first)
  const { runtime, calls } = docker()
  await finishAgentBuild(store, first, runtime)
  expect(calls).toEqual([])
  expect(await store.getAgent(id)).toMatchObject({ state: 'installing', attemptId: second })
  await finishAgentBuild(store, second, runtime)
  await finishAgentBuild(store, second, runtime)
  expect(await store.getAgent(id)).toEqual(active)
  expect(calls.filter(c => c.args[0] === 'build')).toHaveLength(1)
})

function installClock() {
  vi.useFakeTimers({ toFake: ['Date'] })
  onTestFinished(() => {
    vi.useRealTimers()
  })
  return (minutes: number) => vi.setSystemTime(Date.now() + minutes * 60_000)
}

it.each(['local', 'runner'])(
  'recovers a lost %s build result after SQLite accepts writes again',
  async path => {
    const advance = installClock()
    const { db, ports, close } = openSqliteStorage()
    onTestFinished(close)
    const store = ports.config
    const runtime = new NodeDockerRuntime(async args => {
      if (args[0] === 'version') return '29.5.2'
      db.pragma('query_only = ON')
      throw new Error('sensitive docker output')
    })
    if (path === 'local') {
      await expect(installAgent(store, id, { runtime })).rejects.toMatchObject({
        code: 'SQLITE_READONLY',
      })
    } else {
      let attempt = ''
      await installAgent(store, id, { dispatch: async value => void (attempt = value) })
      await expect(finishAgentBuild(store, attempt, runtime)).rejects.toMatchObject({
        code: 'SQLITE_READONLY',
      })
    }
    db.pragma('query_only = OFF')
    const retry = () => installAgent(store, id, { runtime: docker().runtime }, 'failed')
    advance(14)
    expect(await retry()).toBe(false)
    advance(1)
    const failed = { state: 'failed', reason: 'Installation timed out' }
    expect((await listAgents(store))[1]).toMatchObject(failed)
    expect(await store.getAgent(id)).toMatchObject(failed)
    expect(await retry()).toBe(true)
    expect(await store.getAgent(id)).toEqual(active)
  },
)

it('ignores an expired queue delivery even before an admin refreshes the list', async () => {
  const advance = installClock()
  const store = configStore()
  const attempts: string[] = []
  const dispatch = async (attempt: string) => void attempts.push(attempt)
  await installAgent(store, id, { dispatch })
  advance(15)
  const { runtime, calls } = docker()
  await dispatchAgentBuild(store, attempts[0]!, dispatch)
  await finishAgentBuild(store, attempts[0]!, runtime)
  expect(attempts).toHaveLength(1)
  expect(calls).toEqual([])
  expect(await installAgent(store, id, { dispatch }, 'failed')).toBe(true)
  expect(attempts).toHaveLength(2)
  expect(attempts[1]).not.toBe(attempts[0])
})

it('makes an abandoned claim from before leases retryable', async () => {
  const store = configStore()
  await store.putAgent({ ...active, state: 'installing', attemptId: 'old' }, undefined)
  expect((await listAgents(store))[1]).toMatchObject({ state: 'failed' })
  expect(await installAgent(store, id, { runtime: docker().runtime }, 'failed')).toBe(true)
})

it('gives the runner its full build window and ignores a late completion after retry', async () => {
  const advance = installClock()
  const store = configStore()
  const attempts: string[] = []
  const dispatch = async (attempt: string) => void attempts.push(attempt)
  await installAgent(store, id, { dispatch })
  advance(14)
  const started = Promise.withResolvers<void>()
  const done = Promise.withResolvers<void>()
  const runtime = new NodeDockerRuntime(async args => {
    if (args[0] === 'build') {
      started.resolve()
      await done.promise
    }
    return reported
  })
  const completion = finishAgentBuild(store, attempts[0]!, runtime)
  await started.promise
  advance(2)
  const duplicate = docker()
  await finishAgentBuild(store, attempts[0]!, duplicate.runtime)
  expect((await listAgents(store))[1]).toMatchObject({ state: 'installing' })
  expect(duplicate.calls).toEqual([])
  expect(await installAgent(store, id, { dispatch }, 'failed')).toBe(false)
  advance(13)
  const retried = await installAgent(store, id, { dispatch }, 'failed')
  done.resolve()
  await completion
  expect(retried).toBe(true)
  expect(await store.getAgent(id)).toMatchObject({ state: 'installing', attemptId: attempts[1] })
})

it.skipIf(process.env['AGENT_BUILD_CONTRACT'] !== '1')(
  'rejects a real Docker build failure then builds and verifies Claude Code on retry',
  async () => {
    class InvalidRecipe extends NodeDockerRuntime {
      override buildImage(tag: string) {
        return super.buildImage(tag, 'FROM scratch\nINVALID instruction\n')
      }
    }
    const store = configStore()
    await installAgent(store, id, { runtime: new InvalidRecipe() })
    expect(await store.getAgent(id)).toMatchObject({
      state: 'failed',
      reason: expect.stringMatching(/build/i),
    })
    await installAgent(store, id, { runtime: new NodeDockerRuntime() })
    expect(await store.getAgent(id)).toEqual(active)
  },
  600_000,
)
