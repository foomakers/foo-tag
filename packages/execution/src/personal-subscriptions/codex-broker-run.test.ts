import { mkdtemp, readFile, realpath, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { DockerLifecycle } from '../docker-pi/docker-lifecycle.js'
import { FakeDockerRuntime } from '../test-utils/index.js'
import {
  openCodexBrokeredRun,
  pinnedCodexVersion,
  type BrokeredCodexHost,
} from './codex-broker-run.js'
import type { PersonalRunOwner } from './workspace-broker.js'

const owner: PersonalRunOwner = {
  teamId: 't',
  userId: 'a',
  accountId: 'a',
  channelId: 'c',
  provider: 'codex',
  runId: 'r',
}
const replies = [
  { id: 0, result: {} },
  { id: 1, error: { code: -32600, message: 'unknown environment id `local`' } },
  { id: 2, result: { cwd: 'file:///workspace' } },
  {
    id: 3,
    result: {
      thread: {
        id: 'thread',
        modelProvider: 'openai_chatgpt_plan',
        ephemeral: true,
        environments: [
          { environmentId: 'workspace', cwd: '/workspace', runtimeWorkspaceRoots: ['/workspace'] },
        ],
      },
    },
  },
  { id: 4, result: { turn: { id: 'turn' } } },
  {
    method: 'turn/completed',
    params: { threadId: 'thread', turn: { id: 'turn', status: 'completed' } },
  },
]

async function fixture(messages = replies) {
  const trustedHome = await realpath(await mkdtemp(join(tmpdir(), 'ft-codex-')))
  const runtime = new FakeDockerRuntime()
  const calls: string[] = []
  const sent: unknown[] = []
  let approved = true
  const host: BrokeredCodexHost = {
    owner,
    privateHome: trustedHome,
    version: async () => {
      calls.push('version')
      return pinnedCodexVersion
    },
    signIn: async () => ({
      accountId: 'provider-account',
      registration: { accountId: 'provider-account', clientId: 'fixture-client' },
      expiresAt: 10000,
      start: async (launch, signal) =>
        (await launch(
          ['app-server', '--listen', 'stdio://'],
          { ACCESS_TOKEN: 'synthetic-only' },
          signal,
        )) === 'completed',
      disconnect: async () => {
        calls.push('revoke')
        return 'revoked'
      },
    }),
    launch: async (args, env) => {
      calls.push('launch')
      expect(args).toEqual(['app-server', '--listen', 'stdio://'])
      expect(env).toEqual({ ACCESS_TOKEN: 'synthetic-only' })
      expect(runtime.running).toHaveLength(1)
      const config = await readFile(join(trustedHome, 'environments.toml'), 'utf8')
      expect(config).toContain('include_local = false')
      expect(config).not.toContain('synthetic-only')
      return {
        write: line => sent.push(JSON.parse(line)),
        lines: (async function* () {
          for (const msg of messages) yield JSON.stringify(msg)
        })(),
        close: () => {
          calls.push('close')
        },
        terminate: async () => {
          calls.push('terminate')
        },
        wait: async () => 0,
      }
    },
    dispose: async () => {
      calls.push('dispose')
    },
  }
  return {
    calls,
    sent,
    runtime,
    trustedHome,
    setApproved: (value: boolean) => {
      approved = value
    },
    options: {
      owner,
      host,
      lifecycle: new DockerLifecycle(runtime),
      workspace: {
        image: 'sha256:' + 'a'.repeat(64),
        workspaceDir: '/data/workspace',
        trustedHome,
      },
      model: 'fixture-model',
      version: '0.1.0',
      now: () => 100,
      signal: new AbortController().signal,
      providerApproved: async () => approved,
    },
    close: () => rm(trustedHome, { recursive: true, force: true }),
  }
}

it('uses one verified remote workspace and destroys transport config after a completed private turn', async () => {
  const f = await fixture()
  try {
    const grant = await openCodexBrokeredRun(f.options)
    await expect(grant?.run('offline prompt', new AbortController().signal)).resolves.toBe(true)
    expect(f.sent).toContainEqual({
      id: 4,
      method: 'turn/start',
      params: {
        threadId: 'thread',
        input: [{ type: 'text', text: 'offline prompt' }],
        sandboxPolicy: { type: 'externalSandbox', networkAccess: 'restricted' },
      },
    })
    expect(f.runtime.running).toEqual([])
    await expect(stat(join(f.trustedHome, 'environments.toml'))).rejects.toThrow()
    await expect(grant?.run('replay', new AbortController().signal)).resolves.toBe(false)
    await expect(grant?.disconnect()).resolves.toBe(true)
    expect(f.calls).toEqual(['version', 'launch', 'close', 'terminate', 'revoke', 'dispose'])
  } finally {
    await f.close()
  }
})

it('does not launch a provider process without eligibility and verified container profile', async () => {
  const f = await fixture()
  try {
    f.setApproved(false)
    await expect(openCodexBrokeredRun(f.options)).resolves.toBeUndefined()
    expect(f.calls).toEqual([])
    f.setApproved(true)
    const grant = await openCodexBrokeredRun(f.options)
    f.runtime.tamper = actual => ({ ...actual, networkMode: 'bridge' })
    await expect(grant?.run('offline', new AbortController().signal)).resolves.toBe(false)
    expect(f.calls).toEqual(['version'])
    expect(f.runtime.running).toEqual([])
    await expect(grant?.disconnect()).resolves.toBe(true)
  } finally {
    await f.close()
  }
})

it('refuses another owner or mismatched private home before any native action', async () => {
  const f = await fixture()
  try {
    await expect(
      openCodexBrokeredRun({ ...f.options, owner: { ...owner, userId: 'other' } }),
    ).resolves.toBeUndefined()
    await expect(
      openCodexBrokeredRun({
        ...f.options,
        workspace: { ...f.options.workspace, trustedHome: '/other-home' },
      }),
    ).resolves.toBeUndefined()
    expect(f.calls).toEqual([])
  } finally {
    await f.close()
  }
})

it('revokes and disposes independently of a pending Docker removal', async () => {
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
    const grant = await openCodexBrokeredRun(f.options)
    const run = grant!.run('offline prompt', new AbortController().signal)
    await removing.promise
    await expect(grant!.disconnect()).resolves.toBe(false)
    expect(f.calls.slice(-2)).toEqual(['revoke', 'dispose'])
    removal.resolve()
    await expect(run).resolves.toBe(false)
    expect(f.runtime.running).toEqual([])
  } finally {
    removal.resolve()
    await f.close()
  }
})

it('preserves native process termination uncertainty despite successful provider revocation', async () => {
  const f = await fixture()
  try {
    const original = f.options.host.launch
    const host = {
      ...f.options.host,
      launch: async (...args: Parameters<typeof original>) => ({
        ...(await original(...args)),
        terminate: async () => {
          throw new Error('private diagnostic')
        },
      }),
    }
    const grant = await openCodexBrokeredRun({ ...f.options, host })
    await expect(grant!.run('offline prompt', new AbortController().signal)).resolves.toBe(false)
    await expect(grant!.disconnect()).resolves.toBe(false)
    expect(f.calls.slice(-2)).toEqual(['revoke', 'dispose'])
  } finally {
    await f.close()
  }
})
