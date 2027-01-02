import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { DockerLifecycle } from '../docker-pi/docker-lifecycle.js'
import { FakeDockerRuntime } from '../test-utils/index.js'
import {
  openClaudeBrokeredRun,
  pinnedClaudeCodeVersion,
  type BrokeredClaudeTerminal,
} from './claude-broker-run.js'
import { claudeWorkspaceToolName } from './workspace-mcp.js'
import type { PersonalRunOwner } from './workspace-broker.js'

const owner: PersonalRunOwner = {
  teamId: 't',
  userId: 'a',
  accountId: 'a',
  channelId: 'c',
  provider: 'claude-code',
  runId: 'r',
}

async function fixture(tools = [claudeWorkspaceToolName]) {
  const trustedHome = await realpath(await mkdtemp(join(tmpdir(), 'ft-claude-')))
  const calls: string[][] = []
  const runtime = new FakeDockerRuntime()
  let approved = true
  const terminal: BrokeredClaudeTerminal = {
    owner,
    privateHome: trustedHome,
    version: async () => {
      calls.push(['version'])
      return pinnedClaudeCodeVersion
    },
    authenticate: async args => {
      calls.push([...args])
      return true
    },
    status: async args => {
      calls.push([...args])
      return { loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty' }
    },
    logout: async args => {
      calls.push([...args])
      return true
    },
    dispose: async () => {
      calls.push(['dispose'])
    },
    launch: async (args, prompt) => {
      calls.push([...args])
      expect(prompt).toBe('offline prompt')
      expect(runtime.running).toHaveLength(1)
      return {
        lines: (async function* () {
          yield JSON.stringify({
            type: 'system',
            subtype: 'init',
            tools,
            permissionMode: 'default',
            mcp_servers: [{ name: 'footag_broker', status: 'connected' }],
          })
          yield JSON.stringify({ type: 'result', subtype: 'success', is_error: false })
        })(),
        wait: async () => 0,
        terminate: async () => {
          calls.push(['terminate'])
        },
      }
    },
  }
  return {
    calls,
    runtime,
    trustedHome,
    setApproved: (v: boolean) => {
      approved = v
    },
    options: {
      owner,
      terminal,
      lifecycle: new DockerLifecycle(runtime),
      workspace: {
        image: 'sha256:' + 'a'.repeat(64),
        workspaceDir: '/data/workspace',
        trustedHome,
      },
      model: 'claude-sonnet-4-6',
      expiresAt: 10000,
      now: () => 100,
      signal: new AbortController().signal,
      providerApproved: async () => approved,
    },
    close: () => rm(trustedHome, { recursive: true, force: true }),
  }
}

it('never starts native sign-in when provider eligibility is absent', async () => {
  const f = await fixture()
  try {
    f.setApproved(false)
    await expect(openClaudeBrokeredRun(f.options)).resolves.toBeUndefined()
    expect(f.calls).toEqual([])
    expect(f.runtime.running).toEqual([])
  } finally {
    await f.close()
  }
})

it('runs only the native trusted broker configuration after workspace verification and cleans up once', async () => {
  const f = await fixture()
  try {
    const grant = await openClaudeBrokeredRun(f.options)
    await expect(grant?.run('offline prompt', new AbortController().signal)).resolves.toBe(true)
    const launch = f.calls.find(args => args.includes('--strict-mcp-config'))!
    expect(launch).toContain('--no-session-persistence')
    expect(launch).not.toContain('--bare')
    expect(launch).not.toContain('offline prompt')
    expect(launch[launch.indexOf('--tools') + 1]).toBe('')
    const config = JSON.parse(launch[launch.indexOf('--mcp-config') + 1]!)
    expect(Object.keys(config.mcpServers)).toEqual(['footag_broker'])
    expect(config.mcpServers.footag_broker.args[0]).toBe('-i')
    expect(f.runtime.running).toEqual([])
    await expect(grant?.run('replay', new AbortController().signal)).resolves.toBe(false)
    await expect(grant?.disconnect()).resolves.toBe(true)
    expect(f.calls.filter(args => args[0] === 'terminate')).toHaveLength(1)
    expect(f.calls.slice(-2)).toEqual([['auth', 'logout'], ['dispose']])
  } finally {
    await f.close()
  }
})

it('refuses an unexpected native tool list even if the CLI reports successful completion', async () => {
  const f = await fixture([claudeWorkspaceToolName, 'Bash'])
  try {
    const grant = await openClaudeBrokeredRun(f.options)
    await expect(grant?.run('offline prompt', new AbortController().signal)).resolves.toBe(false)
    expect(f.runtime.running).toEqual([])
    await expect(grant?.disconnect()).resolves.toBe(true)
  } finally {
    await f.close()
  }
})

it('checks provider eligibility again before any workspace or inference starts', async () => {
  const f = await fixture()
  try {
    const grant = await openClaudeBrokeredRun(f.options)
    f.setApproved(false)
    await expect(grant?.run('offline prompt', new AbortController().signal)).resolves.toBe(false)
    expect(f.calls.some(args => args.includes('--strict-mcp-config'))).toBe(false)
    expect(f.runtime.running).toEqual([])
    await expect(grant?.disconnect()).resolves.toBe(true)
  } finally {
    await f.close()
  }
})

it('refuses to start a workspace when the grant expires during the eligibility check', async () => {
  const f = await fixture()
  const checking = Promise.withResolvers<void>()
  const eligibility = Promise.withResolvers<boolean>()
  let now = f.options.now()
  let rechecking = false
  try {
    const grant = await openClaudeBrokeredRun({
      ...f.options,
      now: () => now,
      providerApproved: async () => {
        if (!rechecking) return true
        checking.resolve()
        return eligibility.promise
      },
    })
    rechecking = true
    const run = grant!.run('offline prompt', new AbortController().signal)
    await checking.promise
    now = f.options.expiresAt
    eligibility.resolve(true)
    const result = await run
    await expect(grant!.disconnect()).resolves.toBe(true)
    expect(result).toBe(false)
    expect(f.runtime.created).toEqual([])
    expect(f.calls).toEqual([
      ['version'],
      ['auth', 'login'],
      ['auth', 'status'],
      ['auth', 'logout'],
      ['dispose'],
    ])
  } finally {
    eligibility.resolve(false)
    await f.close()
  }
})

it('refuses the wrong owner or provider home before touching the native terminal', async () => {
  const f = await fixture()
  try {
    await expect(
      openClaudeBrokeredRun({ ...f.options, owner: { ...owner, runId: 'other' } }),
    ).resolves.toBeUndefined()
    await expect(
      openClaudeBrokeredRun({
        ...f.options,
        workspace: { ...f.options.workspace, trustedHome: '/other-home' },
      }),
    ).resolves.toBeUndefined()
    expect(f.calls).toEqual([])
  } finally {
    await f.close()
  }
})

it('does not log in with an unpinned Claude binary and disposes the private terminal', async () => {
  const f = await fixture()
  try {
    await expect(
      openClaudeBrokeredRun({
        ...f.options,
        terminal: { ...f.options.terminal, version: async () => 'wrong' },
      }),
    ).resolves.toBeUndefined()
    expect(f.calls).toEqual([['dispose']])
  } finally {
    await f.close()
  }
})

it('logs out and disposes even while Docker removal is unavailable, without claiming success', async () => {
  const f = await fixture()
  const removal = Promise.withResolvers<void>()
  const removing = Promise.withResolvers<void>()
  const normalRemove = f.runtime.remove.bind(f.runtime)
  f.runtime.remove = async id => {
    removing.resolve()
    await removal.promise
    await normalRemove(id)
  }
  try {
    const grant = await openClaudeBrokeredRun(f.options)
    const run = grant!.run('offline prompt', new AbortController().signal)
    await removing.promise
    await expect(grant!.disconnect()).resolves.toBe(false)
    expect(f.calls.slice(-2)).toEqual([['auth', 'logout'], ['dispose']])
    removal.resolve()
    await expect(run).resolves.toBe(false)
    expect(f.runtime.running).toEqual([])
  } finally {
    removal.resolve()
    await f.close()
  }
})

it('preserves a failed native process termination even after successful logout', async () => {
  const f = await fixture()
  try {
    const original = f.options.terminal.launch
    const terminal = {
      ...f.options.terminal,
      launch: async (...args: Parameters<typeof original>) => ({
        ...(await original(...args)),
        terminate: async () => {
          throw new Error('private diagnostic')
        },
      }),
    }
    const grant = await openClaudeBrokeredRun({ ...f.options, terminal })
    await expect(grant!.run('offline prompt', new AbortController().signal)).resolves.toBe(false)
    await expect(grant!.disconnect()).resolves.toBe(false)
    expect(f.calls.slice(-2)).toEqual([['auth', 'logout'], ['dispose']])
  } finally {
    await f.close()
  }
})
