import { spawnPrivateNativeProcess } from './private-child.js'
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { NativeDomainSupervisor } from './native-domain-supervisor.js'
import { supervisedClaudeTerminal } from './native-claude-terminal.js'
import type { PersonalRunOwner } from './workspace-broker.js'
import { claudeSubscriptionLogin } from './claude-sign-in.js'

const owner: PersonalRunOwner = {
  teamId: 't',
  userId: 'alice',
  accountId: 'a',
  channelId: 'c',
  provider: 'claude-code',
  runId: 'r',
}
let parent: string, root: string, workspace: string
const signal = () => new AbortController().signal
beforeEach(async () => {
  parent = await realpath(await mkdtemp(join(tmpdir(), 'ft-domain-')))
  root = join(parent, 'private')
  workspace = join(parent, 'repo')
  await mkdir(root, { mode: 0o700 })
  await mkdir(workspace, { mode: 0o700 })
})
afterEach(async () => {
  await rm(parent, { recursive: true, force: true })
})

it('allocates distinct opaque private homes and excludes a second run of the same member/provider', async () => {
  const stops: string[] = []
  const supervisor = new NativeDomainSupervisor(root, {
    launch: (_owner, options) => spawnPrivateNativeProcess(options),
    verify: async (_owner, home) => (await lstat(home)).mode % 0o1000 === 0o700,
    stop: async (_owner, home) => {
      stops.push(home)
      return true
    },
  })
  const lease = await supervisor.acquire(owner, workspace, signal())
  expect(lease!.home.startsWith(root + '/member-')).toBe(true)
  expect(lease!.home).not.toContain('alice')
  expect(
    await supervisor.acquire({ ...owner, runId: 'second' }, workspace, signal()),
  ).toBeUndefined()
  const bob = await supervisor.acquire({ ...owner, userId: 'bob' }, workspace, signal())
  expect(bob!.home).not.toBe(lease!.home)
  const codex = await supervisor.acquire({ ...owner, provider: 'codex' }, workspace, signal())
  expect(codex!.home).not.toBe(lease!.home)
  await lease!.dispose()
  await lease!.confirmCleanup()
  await lease!.confirmCleanup()
  expect(stops).toEqual([lease!.home])
  await expect(lstat(lease!.home)).rejects.toMatchObject({ code: 'ENOENT' })
  const next = await supervisor.acquire({ ...owner, runId: 'next' }, workspace, signal())
  expect(next!.home).not.toBe(lease!.home)
  await Promise.all([bob!.confirmCleanup(), codex!.confirmCleanup(), next!.confirmCleanup()])
})

it('refuses a workspace overlap and symlinked or permissive root without invoking boundary', async () => {
  let calls = 0
  const boundary = {
    launch: (_owner, options) => spawnPrivateNativeProcess(options),
    verify: async () => {
      calls++
      return true
    },
    stop: async () => true,
  }
  const supervisor = new NativeDomainSupervisor(root, boundary)
  await expect(supervisor.acquire(owner, parent, signal())).rejects.toThrow(
    'Private domain unavailable',
  )
  await chmod(root, 0o755)
  await expect(supervisor.acquire(owner, workspace, signal())).rejects.toThrow(
    'Private domain unavailable',
  )
  await chmod(root, 0o700)
  const link = join(parent, 'link')
  await symlink(root, link)
  await expect(
    new NativeDomainSupervisor(link, boundary).acquire(owner, workspace, signal()),
  ).rejects.toThrow('Private domain unavailable')
  expect(calls).toBe(0)
})

it('quarantines a member/provider when termination fails or its home inode is replaced', async () => {
  const supervisor = new NativeDomainSupervisor(root, {
    launch: (_owner, options) => spawnPrivateNativeProcess(options),
    verify: async () => true,
    stop: async () => false,
  })
  const held = await supervisor.acquire(owner, workspace, signal())
  await expect(held?.dispose()).rejects.toThrow('cleanup unconfirmed')
  expect(await supervisor.acquire({ ...owner, runId: 'next' }, workspace, signal())).toBeUndefined()
  expect(await lstat(held!.home)).toBeDefined()
  const restarted = new NativeDomainSupervisor(root, {
    launch: (_owner, options) => spawnPrivateNativeProcess(options),
    verify: async () => true,
    stop: async () => true,
  })
  expect(
    await restarted.acquire({ ...owner, runId: 'after-restart' }, workspace, signal()),
  ).toBeUndefined()
  const other = new NativeDomainSupervisor(root, {
    launch: (_owner, options) => spawnPrivateNativeProcess(options),
    verify: async () => true,
    stop: async () => true,
  })
  const bob = { ...owner, userId: 'bob' }
  const lease = await other.acquire(bob, workspace, signal())
  await rename(lease!.home, lease!.home + '-replaced')
  await mkdir(lease!.home, { mode: 0o700 })
  expect(await lease?.verifyIsolation(signal())).toBe(false)
  await expect(lease?.dispose()).rejects.toThrow('cleanup unconfirmed')
  expect(await lstat(lease!.home)).toBeDefined()
  expect(await other.acquire({ ...bob, runId: 'next' }, workspace, signal())).toBeUndefined()
})

it('never treats permission-only home setup as egress or domain approval', async () => {
  const stopped: string[] = []
  const supervisor = new NativeDomainSupervisor(root, {
    launch: (_owner, options) => spawnPrivateNativeProcess(options),
    verify: async () => false,
    stop: async (_owner, home) => {
      stopped.push(home)
      return true
    },
  })
  expect(await supervisor.acquire(owner, workspace, signal())).toBeUndefined()
  expect(stopped).toHaveLength(1)
  await expect(lstat(stopped[0]!)).rejects.toMatchObject({ code: 'ENOENT' })
})

it('drives real private status and logout commands without exposing native account material', async () => {
  const supervisor = new NativeDomainSupervisor(root, {
    launch: (_owner, options) => spawnPrivateNativeProcess(options),
    verify: async () => true,
    stop: async () => true,
  })
  const lease = (await supervisor.acquire(owner, workspace, signal()))!
  const binary = join(parent, 'synthetic-claude')
  await writeFile(
    binary,
    `#!${process.execPath}\nconst fs=require('node:fs'); const args=process.argv.slice(2); if(args.join(' ')==='--version') console.log('2.1.358 (Claude Code)'); else if(args.join(' ')==='auth status') console.log(JSON.stringify({loggedIn:true,authMethod:'claude.ai',apiProvider:'firstParty',configDirectory:process.env.CLAUDE_CONFIG_DIR,privateEmail:'synthetic-sentinel'})); else if(args.join(' ')==='auth logout') fs.writeFileSync(process.env.HOME+'/logged-out','ok'); else process.exit(1);`,
    { mode: 0o700 },
  )
  let logins = 0
  const native = {
    owner,
    home: lease.home,
    binary,
    login: async () => {
      logins++
      return true
    },
  }
  expect(() =>
    supervisedClaudeTerminal(lease, binary, { ...native, owner: { ...owner, userId: 'bob' } }),
  ).toThrow('member terminal refused')
  const terminal = supervisedClaudeTerminal(lease, binary, native)
  expect(await terminal.version(signal())).toBe('2.1.358 (Claude Code)')
  expect(await terminal.status(['auth', 'status'], signal())).toEqual({
    loggedIn: true,
    authMethod: 'claude.ai',
    apiProvider: 'firstParty',
  })
  const login = await claudeSubscriptionLogin(terminal, Date.now() + 10000, signal())
  expect(logins).toBe(1)
  expect(await login?.disconnect()).toBe('logged-out')
  await lease.confirmCleanup()
  await expect(lstat(lease.home)).rejects.toMatchObject({ code: 'ENOENT' })
})

it('only launches within the bound owner and home and rechecks the boundary immediately before launch', async () => {
  let allowed = true
  let launched = 0
  const boundary = {
    verify: async () => allowed,
    launch: async (
      _owner: PersonalRunOwner,
      _options: Parameters<typeof spawnPrivateNativeProcess>[0],
    ) => {
      launched++
      throw new Error('offline launch sentinel')
    },
    stop: async () => true,
  }
  const first = new NativeDomainSupervisor(root, boundary)
  const second = new NativeDomainSupervisor(root, boundary)
  const [a, b] = await Promise.all([
    first.acquire(owner, workspace, signal()),
    second.acquire({ ...owner, runId: 'second' }, workspace, signal()),
  ])
  expect([a, b].filter(Boolean)).toHaveLength(1)
  const lease = (a ?? b)!
  const options = {
    binary: '/synthetic',
    home: lease.home,
    provider: owner.provider,
    args: ['--version'],
    signal: signal(),
  }
  await expect(lease.launch({ ...options, home: workspace })).rejects.toThrow(
    'Private native launch refused',
  )
  await expect(lease.launch({ ...options, provider: 'codex' })).rejects.toThrow(
    'Private native launch refused',
  )
  allowed = false
  await expect(lease.launch(options)).rejects.toThrow('Private native launch refused')
  expect(launched).toBe(0)
  allowed = true
  await expect(lease.launch(options)).rejects.toThrow('offline launch sentinel')
  expect(launched).toBe(1)
  await lease.confirmCleanup()
})

it('seals pending verification before cleanup and never starts a late native process', async () => {
  const entered = Promise.withResolvers<void>()
  const verified = Promise.withResolvers<boolean>()
  let verifyCount = 0,
    launches = 0,
    stops = 0
  const boundary = {
    verify: async () => {
      if (++verifyCount === 1) return true
      entered.resolve()
      return verified.promise
    },
    launch: async () => {
      launches++
      throw new Error('late launch')
    },
    stop: async () => {
      stops++
      return true
    },
  }
  const supervisor = new NativeDomainSupervisor(root, boundary)
  const lease = (await supervisor.acquire(owner, workspace, signal()))!
  const launched = lease
    .launch({
      binary: '/synthetic',
      home: lease.home,
      provider: owner.provider,
      args: [],
      signal: signal(),
    })
    .catch(error => error as Error)
  await entered.promise
  const cleanup = lease.confirmCleanup()
  expect(stops).toBe(0)
  expect(
    await new NativeDomainSupervisor(root, boundary).acquire(
      { ...owner, runId: 'r2' },
      workspace,
      signal(),
    ),
  ).toBeUndefined()
  verified.resolve(true)
  expect((await launched).message).toContain('Private native launch refused')
  expect(launches).toBe(0)
  await cleanup
  expect(stops).toBe(1)
  await expect(lstat(lease.home)).rejects.toMatchObject({ code: 'ENOENT' })
})

it('terminates a late returned process before the independent stop and durable lock release', async () => {
  const entered = Promise.withResolvers<void>()
  const returned = Promise.withResolvers<Awaited<ReturnType<typeof spawnPrivateNativeProcess>>>()
  const events: string[] = []
  const boundary = {
    verify: async () => true,
    launch: async () => {
      entered.resolve()
      return returned.promise
    },
    stop: async () => {
      events.push('stop')
      return true
    },
  }
  const lease = (await new NativeDomainSupervisor(root, boundary).acquire(
    owner,
    workspace,
    signal(),
  ))!
  const launched = lease
    .launch({
      binary: '/synthetic',
      home: lease.home,
      provider: owner.provider,
      args: [],
      signal: signal(),
    })
    .catch(error => error as Error)
  await entered.promise
  const cleanup = lease.confirmCleanup()
  expect(events).toEqual([])
  expect(
    await new NativeDomainSupervisor(root, boundary).acquire(
      { ...owner, runId: 'r2' },
      workspace,
      signal(),
    ),
  ).toBeUndefined()
  returned.resolve({
    lines: (async function* () {})(),
    write: () => undefined,
    close: () => undefined,
    wait: async () => 0,
    terminate: async () => {
      events.push('terminate')
    },
  })
  expect((await launched).message).toContain('Private native launch refused')
  await cleanup
  expect(events).toEqual(['terminate', 'stop'])
  await expect(lstat(lease.home)).rejects.toMatchObject({ code: 'ENOENT' })
})

it('bounds unresolved launch cleanup and retains durable quarantine despite a late process', async () => {
  const entered = Promise.withResolvers<void>()
  const returned = Promise.withResolvers<Awaited<ReturnType<typeof spawnPrivateNativeProcess>>>()
  const events: string[] = []
  const boundary = {
    verify: async () => true,
    launch: async () => {
      entered.resolve()
      return returned.promise
    },
    stop: async () => {
      events.push('stop')
      return true
    },
  }
  const lease = (await new NativeDomainSupervisor(root, boundary).acquire(
    owner,
    workspace,
    signal(),
  ))!
  const launched = lease
    .launch({
      binary: '/synthetic',
      home: lease.home,
      provider: owner.provider,
      args: [],
      signal: signal(),
    })
    .catch(error => error as Error)
  await entered.promise
  vi.useFakeTimers()
  try {
    const cleanup = lease.confirmCleanup().catch(error => error as Error)
    await vi.advanceTimersByTimeAsync(15_001)
    expect(((await cleanup) as Error).message).toContain('cleanup unconfirmed')
    expect(events).toEqual(['stop'])
  } finally {
    vi.useRealTimers()
  }
  const restarted = new NativeDomainSupervisor(root, boundary)
  expect(await restarted.acquire({ ...owner, runId: 'r2' }, workspace, signal())).toBeUndefined()
  returned.resolve({
    lines: (async function* () {})(),
    write: () => undefined,
    close: () => undefined,
    wait: async () => 0,
    terminate: async () => {
      events.push('terminate')
    },
  })
  expect((await launched).message).toContain('Private native launch refused')
  expect(events).toEqual(['stop', 'terminate'])
  expect(await lstat(lease.home)).toBeDefined()
  expect(await restarted.acquire({ ...owner, runId: 'r3' }, workspace, signal())).toBeUndefined()
})
