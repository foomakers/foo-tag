import { fakeProviderProxies } from '../test-utils/fake-model-proxy.js'
import { describe, it, expect, vi } from 'vitest'
import { FakeDockerRuntime } from '../test-utils/index.js'
import { UnknownJobError, type SandboxEvent } from '../sandbox-provider.js'
import { DockerLifecycle } from './docker-lifecycle.js'
import { DockerPiSandboxProvider, type DockerPiProviderDeps } from './provider.js'

function setup(over: Partial<DockerPiProviderDeps> = {}) {
  const runtime = new FakeDockerRuntime()
  const prepared: Array<[string, string]> = []
  const provider = new DockerPiSandboxProvider({
    ...fakeProviderProxies(),
    lifecycle: new DockerLifecycle(runtime),
    resolveMount: async () => ({ commit: 'c0ffee', skills: ['.pi/skills/a'] }),
    prepareWorkspace: async (repo, commit) => {
      prepared.push([repo, commit])
      return `/data/${repo}@${commit}`
    },
    image: 'learnn/pi:1.4.0',
    stopTimeoutMs: 50,
    ...over,
  })
  return { runtime, provider, prepared }
}

const req = { channelId: 'C1', repo: 'o/r', prompt: 'go' }

async function drain(it: AsyncIterable<SandboxEvent>): Promise<SandboxEvent[]> {
  const out: SandboxEvent[] = []
  for await (const e of it) out.push(e)
  return out
}

describe('DockerPiSandboxProvider', () => {
  it.each(['network', 'database', 'workspace', 'probe unavailable'])(
    'rejects %s before handing a prompt to pi',
    async check => {
      const lease = await fakeProviderProxies().modelProxy.open()
      const activate = vi.spyOn(lease, 'activate')
      const close = vi.spyOn(lease, 'close')
      const { provider, runtime } = setup({ modelProxy: { open: async () => lease } })
      runtime.verifyIsolation = async () => {
        throw new Error(check)
      }
      await expect(provider.startJob(req)).rejects.toThrow(`self-test-failed): ${check}`)
      expect(activate).not.toHaveBeenCalled()
      expect(close).toHaveBeenCalledOnce()
      expect(runtime.running).toEqual([])
      expect([...runtime.pis.values()].flatMap(pi => pi.commands)).toEqual([])
    },
  )

  it('startJob: clone at the pinned commit, one container, started then input-received (AC-1/2)', async () => {
    const { runtime, provider, prepared } = setup()
    const { jobId } = await provider.startJob(req)
    expect(prepared).toEqual([['o/r', 'c0ffee']])
    expect(runtime.created).toHaveLength(1)
    expect(runtime.created[0]!.args).toContain(
      'type=bind,src=/data/o/r@c0ffee,dst=/workspace,bind-recursive=disabled',
    )
    // skills only from the clone
    const args = runtime.commands.get(jobId)
    expect(args).toEqual(
      expect.arrayContaining(['--no-skills', '--skill', '/workspace/.pi/skills/a']),
    )
    runtime.pis.get(jobId)!.settle()
    expect((await drain(provider.events(jobId))).map(e => e.type)).toEqual([
      'started',
      'input-received',
      'output',
      'completed',
    ])
    expect(runtime.running).toEqual([])
  })

  it('yields pi output in order and a coalesced completed result (AC-2/5)', async () => {
    const { runtime, provider } = setup()
    const { jobId } = await provider.startJob(req)
    const pi = runtime.pis.get(jobId)!
    pi.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '!' } })
    pi.settle()
    await drain(provider.events(jobId))
    expect(await provider.result(jobId)).toEqual({
      jobId,
      status: 'completed',
      output: 'echo: go!',
    })
  })

  it('activates the mounted model lease for the actual container and revokes on stop', async () => {
    const lease = {
      model: 'claude',
      token: 'test-capability',
      socket: { hostPath: '/host/s', containerPath: '/run/model-proxy.sock' },
      activate: vi.fn(),
      close: vi.fn(async () => {}),
    }
    const { runtime, provider } = setup({ modelProxy: { open: async () => lease } })
    const verify = vi.spyOn(runtime, 'verifyIsolation')
    const attach = vi.spyOn(runtime, 'attach')
    const run = { id: 'run-1', generation: 3 }
    const { jobId } = await provider.startJob({ ...req, run })
    expect(lease.activate).toHaveBeenCalledWith(jobId, run)
    expect(verify).toHaveBeenCalledBefore(lease.activate)
    expect(lease.activate).toHaveBeenCalledBefore(attach)
    expect(runtime.created[0]!.args).toContain(
      'type=bind,src=/host/s,dst=/run/model-proxy.sock,readonly',
    )
    expect(runtime.created[0]!.args).not.toContain('test-capability')
    expect(runtime.commands.get(jobId)).toContain('test-capability')
    await provider.stop(jobId)
    expect(lease.close).toHaveBeenCalled()
  })

  it('sendInput forwards a pi prompt and emits input-received (AC-3)', async () => {
    const { runtime, provider } = setup()
    const { jobId } = await provider.startJob(req)
    await provider.sendInput(jobId, 'more')
    const pi = runtime.pis.get(jobId)!
    expect(pi.commands.at(-1)).toEqual({ type: 'follow_up', message: 'more' })
    pi.settle()
    const events = await drain(provider.events(jobId))
    expect(events).toContainEqual({ type: 'input-received', jobId, text: 'more' })
  })

  it('sendInput / stop on a terminal job reject (AC-3)', async () => {
    const { runtime, provider } = setup()
    const { jobId } = await provider.startJob(req)
    runtime.pis.get(jobId)!.settle()
    await drain(provider.events(jobId))
    await expect(provider.sendInput(jobId, 'x')).rejects.toThrow()
    await expect(provider.stop(jobId)).rejects.toThrow()
  })

  it('stop aborts the turn, reaps the container, emits stopped (AC-4)', async () => {
    const { runtime, provider } = setup()
    const { jobId } = await provider.startJob(req)
    await provider.stop(jobId)
    expect(runtime.pis.get(jobId)!.commands.some(c => c.type === 'abort')).toBe(true)
    expect(runtime.running).toEqual([])
    const events = await drain(provider.events(jobId))
    expect(events.at(-1)).toEqual({ type: 'stopped', jobId })
    expect(events.filter(e => e.type === 'stopped')).toHaveLength(1)
    expect((await provider.result(jobId)).status).toBe('stopped')
  })

  it('stop forces teardown when pi never settles the abort', async () => {
    const { runtime, provider } = setup()
    const { jobId } = await provider.startJob(req)
    runtime.pis.get(jobId)!.write = () => undefined // pi hung: no settle
    await provider.stop(jobId)
    expect(runtime.running).toEqual([])
    expect((await provider.result(jobId)).status).toBe('stopped')
  })

  it('pi crash / stream break → failed, container reaped, no leak', async () => {
    const { runtime, provider } = setup()
    const { jobId } = await provider.startJob(req)
    runtime.pis.get(jobId)!.crash()
    const events = await drain(provider.events(jobId))
    expect(events.map(e => e.type)).not.toContain('completed')
    expect((await provider.result(jobId)).status).toBe('failed')
    expect(runtime.running).toEqual([])
  })

  it('an aborted settle nobody asked for is failed, not completed', async () => {
    const { runtime, provider } = setup()
    const { jobId } = await provider.startJob(req)
    runtime.pis.get(jobId)!.emit({ type: 'agent_settled', aborted: true })
    await drain(provider.events(jobId))
    expect((await provider.result(jobId)).status).toBe('failed')
  })

  it('unknown job rejects with UnknownJobError on every operation (AC-5)', async () => {
    const { provider } = setup()
    await expect(provider.result('nope')).rejects.toBeInstanceOf(UnknownJobError)
    await expect(provider.sendInput('nope', 'x')).rejects.toBeInstanceOf(UnknownJobError)
    await expect(provider.stop('nope')).rejects.toBeInstanceOf(UnknownJobError)
    expect(() => provider.events('nope')).toThrow(UnknownJobError)
  })

  it('concurrent jobs get distinct ids and isolated containers/state', async () => {
    const { runtime, provider } = setup()
    const a = await provider.startJob({ ...req, prompt: 'a' })
    const b = await provider.startJob({ ...req, prompt: 'b' })
    expect(a.jobId).not.toBe(b.jobId)
    expect(runtime.created).toHaveLength(2)
    runtime.pis.get(a.jobId)!.settle()
    await drain(provider.events(a.jobId))
    expect((await provider.result(a.jobId)).output).toBe('echo: a')
    await expect(provider.result(b.jobId)).rejects.toThrow()
  })

  it('fails closed on Docker failure: no job, no container (AC-6)', async () => {
    const { runtime, provider } = setup()
    runtime.pingError = new Error('down')
    await expect(provider.startJob(req)).rejects.toThrow(/fail-closed/)
    expect(runtime.created).toHaveLength(0)
  })

  it('fails closed on self-test failure: no job, container reaped (AC-6)', async () => {
    const { runtime, provider } = setup()
    runtime.tamper = r => ({ ...r, networkMode: 'bridge' })
    await expect(provider.startJob(req)).rejects.toThrow(/self-test/)
    expect(runtime.running).toEqual([])
  })
})
