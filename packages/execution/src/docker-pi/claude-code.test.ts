import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { openSqliteStorage } from '@learnn/storage-sqlite'
import { dockerAgents } from '../agents/catalogue.js'
import { disableAgent } from '../agents/install.js'
import type { SandboxSnapshot } from '../environment/start-plan.js'
import type { PluginSkill } from '../repository-workspace/skill-validator.js'
import { requester } from '../sandbox-connectors/__tests__/harness.js'
import { FakeDockerRuntime, fakeProviderProxies } from '../test-utils/index.js'
import { DockerLifecycle } from './docker-lifecycle.js'
import { DockerPiSandboxProvider } from './provider.js'

const agent = 'claude-code'
const image = dockerAgents[agent].image
const active = { id: agent, state: 'active', default: false, image } as const
const snapshot: SandboxSnapshot = {
  agent,
  environmentId: 'e',
  model: 'claude-sonnet-4-6',
  provider: 'anthropic',
  effort: 'low',
  setupScript: '',
  variables: [],
}
const job = { channelId: 'C1', repo: 'o/r', prompt: 'go', snapshot, requester }
const success = { type: 'result', subtype: 'success', is_error: false, result: 'socket reply' }

async function setup(plugins: PluginSkill[] = []) {
  const runtime = new FakeDockerRuntime()
  const { modelProxy, connectorProxy, egressProxy } = fakeProviderProxies()
  const storage = openSqliteStorage()
  onTestFinished(() => storage.close())
  const agents = storage.ports.config
  await agents.putAgent(active, undefined)
  const root = await mkdtemp(join(tmpdir(), 'cc-'))
  const grants: unknown[] = []
  let copies = 0
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const provider = new DockerPiSandboxProvider({
    lifecycle: new DockerLifecycle(runtime),
    agents,
    image: 'pi:1.4.0',
    resolveMount: async () => ({ commit: 'c', skills: ['.pi/skills/run'], plugins }),
    copyPlugins: async ready => {
      copies++
      return { dir: join(root, 'plugins'), ready, leftOut: [] }
    },
    prepareWorkspace: async () => join(root, 'workspace'),
    modelProxy,
    egressProxy,
    connectorProxy: {
      open(who) {
        if (who) grants.push(who)
        return connectorProxy.open()
      },
    },
    stopTimeoutMs: 5,
  })
  return { runtime, provider, agents, grants, copies: () => copies }
}

it('keeps Claude Code isolated even when a snapshot carries open pi rules', async () => {
  const { provider, runtime, grants } = await setup()
  const { jobId } = await provider.startJob({
    ...job,
    snapshot: { ...snapshot, network: { level: 'open' } },
  })
  expect(runtime.created[0]!.args.join(' ')).not.toContain('/run/egress-proxy.sock')
  expect(runtime.commands.get(jobId)).not.toContain('--offline')
  expect(grants).toEqual([])
  await provider.stop(jobId)
})

it('ignores plugins even if resolved and refuses a request to run one before Docker', async () => {
  const plugins = [
    {
      repo: 'acme/skills',
      commit: 'a'.repeat(40),
      plugin: 'flow',
      name: 'notes',
      dir: 'skills/notes',
    },
  ]
  const { provider, runtime, copies } = await setup(plugins)
  await expect(provider.startJob({ ...job, plugins, pluginSkill: 'notes' })).rejects.toThrow(
    'Plugin skill unavailable',
  )
  expect(runtime.created).toEqual([])
  const { jobId } = await provider.startJob({ ...job, plugins })
  expect(copies()).toBe(0)
  expect(runtime.created[0]!.args.join(' ')).not.toContain('/plugins')
  expect(runtime.commands.get(jobId)?.join(' ')).not.toContain('/plugins')
  await provider.stop(jobId)
})

it('never keeps a Claude Code container or grants tools even with a pi idle timer', async () => {
  const { provider, runtime, grants, copies } = await setup()
  const { jobId } = await provider.startJob({ ...job, keep: { key: 'thread', minutes: 30 } })
  const io = runtime.pis.get(jobId)!
  io.emit(success)
  io.crash()
  await Array.fromAsync(provider.events(jobId))
  expect(await provider.result(jobId)).not.toHaveProperty('kept')
  expect(provider.kept).toBe(0)
  expect(runtime.running).toEqual([])
  expect(grants).toEqual([])
  expect(copies()).toBe(0)
})

it('selects the pinned image, gives no Connector access and waits for the skill argument reply', async () => {
  const { provider, runtime, agents, grants } = await setup()
  const prompt = 'Run the repository skill "refine".'
  const { jobId } = await provider.startJob({ ...job, prompt })
  const io = runtime.pis.get(jobId)!
  await provider.sendInput(jobId, 'story 13')
  await disableAgent(agents, agent)
  io.emit({ type: 'assistant', message: { content: [{ type: 'text', text: 'intermediate' }] } })
  io.emit({ ...success, result: 'missing argument' })
  io.emit(success)
  io.crash()
  const events = await Array.fromAsync(provider.events(jobId))
  expect(runtime.created[0]!.args).toContain(image)
  expect(grants).toEqual([])
  expect(runtime.commands.get(jobId)?.join(' ')).not.toMatch(
    /fake-connector-capability|\.pi\/skills/,
  )
  expect(io.commands).toEqual(
    [prompt, 'story 13'].map(content => ({ type: 'user', message: { role: 'user', content } })),
  )
  expect(events.filter(e => e.type === 'output')).toEqual([
    { type: 'output', jobId, text: 'socket reply' },
  ])
  expect(events.at(-1)).toEqual({ type: 'completed', jobId })
  expect(await provider.result(jobId)).toEqual({
    jobId,
    status: 'completed',
    output: 'socket reply',
  })
  expect(runtime.running).toEqual([])
})

it('sends all queued inputs in order as one follow-up before completing', async () => {
  const { provider, runtime } = await setup()
  const { jobId } = await provider.startJob(job)
  const io = runtime.pis.get(jobId)!
  await provider.sendInput(jobId, 'use the draft')
  await provider.sendInput(jobId, 'story 13')
  expect(io.commands).toHaveLength(1)
  io.emit({ ...success, result: 'missing argument' })
  io.emit(success)
  io.crash()
  await Array.fromAsync(provider.events(jobId))
  expect(io.commands[1]?.message).toEqual({ role: 'user', content: 'use the draft\nstory 13' })
  expect(await provider.result(jobId)).toEqual({
    jobId,
    status: 'completed',
    output: success.result,
  })
})

it('fails without publishing a partial answer when the skill argument gets no result', async () => {
  const { provider, runtime } = await setup()
  const { jobId } = await provider.startJob(job)
  const io = runtime.pis.get(jobId)!
  await provider.sendInput(jobId, 'story 13')
  io.emit(success)
  io.crash()
  const events = await Array.fromAsync(provider.events(jobId))
  expect(events.map(e => e.type)).toEqual(['started', 'input-received', 'input-received'])
  expect(await provider.result(jobId)).toEqual({ jobId, status: 'failed', output: '' })
})

it.each([
  { ...success, subtype: 'error_during_execution', result: 'private diagnostics' },
  { ...success, is_error: true, result: 'private diagnostics' },
  { ...success, result: { reason: 'private diagnostics' } },
  { type: 'assistant', message: { content: 'private diagnostics' } },
])('fails closed on a malformed, failed or incomplete turn %#', async record => {
  const { provider, runtime } = await setup()
  const { jobId } = await provider.startJob(job)
  const io = runtime.pis.get(jobId)!
  io.emit(record)
  io.crash()
  const events = await Array.fromAsync(provider.events(jobId))
  expect(events.map(e => e.type)).toEqual(['started', 'input-received'])
  expect(await provider.result(jobId)).toEqual({ jobId, status: 'failed', output: '' })
  expect(runtime.running).toEqual([])
})

it('refuses a disabled or stale installation before starting Docker', async () => {
  const { provider, runtime, agents } = await setup()
  await disableAgent(agents, agent)
  await expect(provider.startJob(job)).rejects.toThrow()
  const off = await agents.getAgent(agent)
  expect(await agents.putAgent({ ...active, image: 'untrusted' }, off)).toBe(true)
  await expect(provider.startJob(job)).rejects.toThrow()
  expect(runtime.created).toEqual([])
})

it('stops a running Claude Code job and removes the container', async () => {
  const { provider, runtime } = await setup()
  const { jobId } = await provider.startJob(job)
  await provider.stop(jobId)
  expect(await provider.result(jobId)).toEqual({ jobId, status: 'stopped', output: '' })
  expect(runtime.running).toEqual([])
})
