import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SandboxSnapshot } from '@learnn/shared'
import { piModel } from '../model-proxy/pi-model.js'
import type { ModelLease, RunModelProxy } from '../model-proxy/run.js'
import type { StartJobRequest } from '../sandbox-provider.js'
import { fakeProviderProxies } from '../test-utils/fake-model-proxy.js'
import { FakeDockerRuntime, FakePiRpc } from '../test-utils/index.js'
import { DockerLifecycle } from './docker-lifecycle.js'
import { DockerPiSandboxProvider, type DockerPiProviderDeps } from './provider.js'

const MINUTE = 60_000
beforeEach(() => void vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }))
afterEach(() => void vi.useRealTimers())

const snapshot: SandboxSnapshot = {
  ...{ environmentId: 'e1', agent: 'pi', provider: 'anthropic', model: 'm1' },
  ...{ setupScript: 'make setup', variables: [{ name: 'A', value: 'first' }] },
}

/** Records which token is live on the one socket of each container. */
function recordingProxy() {
  const calls: string[] = []
  let n = 0
  const modelProxy: RunModelProxy = {
    async open(requested, socket) {
      const token = `token-${++n}`
      const lease: ModelLease = {
        model: requested?.model ?? 'claude',
        pi: piModel(),
        token,
        socket: socket ?? { hostPath: `/host/${n}`, containerPath: '/run/model-proxy.sock' },
        activate: job => void calls.push(`activate ${token} ${job}`),
        close: async keepSocket => void calls.push(`${keepSocket ? 'revoke' : 'close'} ${token}`),
      }
      return lease
    },
  }
  return { modelProxy, calls }
}

async function setup(over: Partial<DockerPiProviderDeps> = {}) {
  const runtime = new FakeDockerRuntime()
  const { modelProxy, calls } = recordingProxy()
  const dirs: string[] = []
  const stopped: string[] = []
  const provider = new DockerPiSandboxProvider({
    ...fakeProviderProxies(),
    modelProxy,
    lifecycle: new DockerLifecycle(runtime),
    resolveMount: async () => ({ commit: 'c0ffee', skills: ['.pi/skills/a'] }),
    prepareWorkspace: async () => {
      const dir = await mkdtemp(join(tmpdir(), 'keep-'))
      dirs.push(dir)
      return dir
    },
    image: 'learnn/pi:1.4.0',
    stopTimeoutMs: 50,
    onStopped: (key, id) => void stopped.push(`${key} ${id}`),
    ...over,
  })
  const start = (key: string, minutes = 30, sandboxId?: string, more: object = {}) => {
    const request: StartJobRequest = {
      ...{ channelId: 'C1', repo: 'o/r', prompt: 'go', snapshot },
      keep: { key, minutes, ...(sandboxId && { resume: { sandboxId } }) },
      ...more,
    }
    return provider.startJob(request)
  }
  const settle = async (jobId: string, how: 'settle' | 'crash' = 'settle') => {
    const box = runtime.running.find(id => jobId.startsWith(id))!
    runtime.pis.get(box)![how]()
    for await (const _ of provider.events(jobId)) void _
    return provider.result(jobId)
  }
  /** One finished run of the thread; its sandbox. */
  const run = async (key: string, minutes = 30) => {
    const { jobId } = await start(key, minutes)
    await settle(jobId)
    return jobId
  }
  return { runtime, provider, calls, dirs, stopped, start, settle, run }
}

const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  )

describe('a pi sandbox between runs', () => {
  it('keeps container and working tree, with no process and no valid capability', async () => {
    const { runtime, calls, dirs, run, provider } = await setup()
    const id = await run('t1')
    expect(runtime.running).toEqual([id])
    expect(runtime.quiesced).toEqual([id])
    expect(calls).toEqual([`activate token-1 ${id}`, 'revoke token-1'])
    expect(await exists(dirs[0]!)).toBe(true)
    expect(provider.kept).toBe(1)
  })

  it('takes the next run: same container and files, a new pi, a new capability', async () => {
    const { runtime, provider, calls, dirs, run, start, settle } = await setup()
    const id = await run('t1')
    await writeFile(join(dirs[0]!, 'edit.txt'), 'uncommitted')
    const pi = runtime.pis.get(id)
    const next = await start('t1', 30, id, {
      prompt: 'again',
      snapshot: { ...snapshot, model: 'm2', variables: [{ name: 'A', value: 'edited' }] },
    })
    expect(next.restored).toEqual({ state: 'same-sandbox' })
    expect(runtime.created).toHaveLength(1)
    expect(await readFile(join(dirs[0]!, 'edit.txt'), 'utf8')).toBe('uncommitted')
    expect(runtime.pis.get(id)).not.toBe(pi)
    expect(runtime.pis.get(id)!.commands).toEqual([{ type: 'prompt', message: 'again' }])
    expect(calls.slice(2)).toEqual([`activate token-2 ${next.jobId}`])
    const command = runtime.commands.get(id)!
    expect(command).toEqual(expect.arrayContaining(['token-2', 'm2', '/workspace/.pi/skills/a']))
    // Its environment is the one it started with; the setup has already run.
    const launch = command.find(part => part.startsWith('{'))!
    expect(JSON.parse(launch)).toMatchObject({ variables: [{ name: 'A', value: 'first' }] })
    expect(launch).not.toContain('make setup')
    expect(await settle(next.jobId)).toMatchObject({ jobId: next.jobId, output: 'echo: again' })
    expect(provider.kept).toBe(1)
  })

  it('stops once its minutes elapse; a run in between starts them again', async () => {
    const { runtime, provider, calls, dirs, stopped, run, start, settle } = await setup()
    const id = await run('t1', 10)
    await vi.advanceTimersByTimeAsync(9 * MINUTE)
    const { jobId } = await start('t1', 10, id)
    await vi.advanceTimersByTimeAsync(60 * MINUTE)
    expect(runtime.running).toEqual([id])
    await settle(jobId)
    await vi.advanceTimersByTimeAsync(10 * MINUTE - 1)
    expect(runtime.running).toEqual([id])
    await vi.advanceTimersByTimeAsync(1)
    vi.useRealTimers()
    await vi.waitFor(() => expect(stopped).toEqual([`t1 ${id}`]))
    expect(runtime.running).toEqual([])
    expect(calls.at(-1)).toBe('close token-2')
    expect(await exists(dirs[0]!)).toBe(false)
    expect(provider.kept).toBe(0)
  })

  it('0 minutes end it with its run', async () => {
    const { runtime, start, settle, dirs } = await setup()
    const { jobId } = await start('t1', 0)
    expect((await settle(jobId)).kept).toBeUndefined()
    expect(runtime.running).toEqual([])
    expect(await exists(dirs[0]!)).toBe(false)
  })

  it('stop ends an idle one, and one that is running is not kept', async () => {
    const { runtime, provider, stopped, run, start } = await setup()
    const id = await run('t1')
    await provider.stop(id)
    expect(runtime.running).toEqual([])
    expect(stopped).toEqual([`t1 ${id}`])
    const { jobId } = await start('t1')
    await provider.stop(jobId)
    expect(provider.kept).toBe(0)
    expect(runtime.running).toEqual([])
  })

  it('stopKept ends all of them', async () => {
    const { runtime, provider, run } = await setup()
    await run('t1')
    await run('t2')
    await provider.stopKept()
    expect(runtime.running).toEqual([])
    expect(provider.kept).toBe(0)
  })
})

describe('a new sandbox instead of the kept one', () => {
  it('when the thread does not continue it: the kept one stops first', async () => {
    const { runtime, run, start } = await setup()
    const id = await run('t1')
    const next = await start('t1')
    expect(next.restored).toEqual({ state: 'new-sandbox', commit: 'c0ffee' })
    expect(runtime.running).toEqual([next.jobId])
    expect(runtime.removed).toContain(id)
  })

  it('when it is gone, as after a crash of the service', async () => {
    const { start } = await setup()
    expect((await start('t1', 30, 'gone')).restored).toEqual({
      ...{ state: 'new-sandbox', commit: 'c0ffee' },
    })
  })

  it.each(['attach', 'isolation'])('when pi cannot restart in it: %s', async why => {
    const { runtime, calls, run, start } = await setup()
    const id = await run('t1')
    const fail = async () => {
      runtime.attach = FakeDockerRuntime.prototype.attach.bind(runtime)
      runtime.verifyIsolation = async () => {}
      throw new Error(why)
    }
    if (why === 'attach') runtime.attach = fail
    else runtime.verifyIsolation = fail
    const next = await start('t1', 30, id)
    expect(next.restored?.state).toBe('new-sandbox')
    expect(runtime.running).toEqual([next.jobId])
    expect(calls).toContain('close token-2')
  })

  it('is not needed when the model cannot be served: the kept one waits on', async () => {
    const { runtime, provider, run, start } = await setup({
      modelProxy: {
        open: async (requested, socket) => {
          if (requested?.model === 'off') throw new Error('provider off')
          return { ...(await fakeProviderProxies().modelProxy.open()), ...(socket && { socket }) }
        },
      },
    })
    const id = await run('t1')
    const off = { snapshot: { ...snapshot, model: 'off' } }
    await expect(start('t1', 30, id, off)).rejects.toThrow('provider off')
    expect(provider.kept).toBe(1)
    expect((await start('t1', 30, id)).restored).toEqual({ state: 'same-sandbox' })
    expect(runtime.running).toEqual([id])
  })

  it('when its processes could not be ended, it was never kept', async () => {
    const { runtime, start, settle } = await setup()
    const { jobId } = await start('t1')
    runtime.quiesceError = new Error('daemon busy')
    expect((await settle(jobId)).kept).toBeUndefined()
    expect(runtime.running).toEqual([])
  })

  it('a failed run keeps its files', async () => {
    const { runtime, start, settle } = await setup()
    const { jobId } = await start('t1')
    expect(await settle(jobId, 'crash')).toMatchObject({ status: 'failed', kept: {} })
    expect(runtime.running).toEqual([jobId])
  })

  it('a run that ended before pi answered, as when the setup script fails, keeps nothing', async () => {
    const { runtime, start, settle } = await setup()
    const silent = new FakePiRpc()
    silent.write = () => undefined
    runtime.attach = async id => (runtime.pis.set(id, silent), silent)
    const { jobId } = await start('t1')
    const result = await settle(jobId, 'crash')
    expect(result.status).toBe('failed')
    expect(result.kept).toBeUndefined()
    expect(runtime.running).toEqual([])
  })
})

describe('the cap on sandboxes', () => {
  it('a start at the cap stops the one idle for longest', async () => {
    const { runtime, stopped, run, start, settle } = await setup({ maxSandboxes: 3 })
    const oldest = await run('t1')
    const newer = await run('t2')
    // t1 runs again: t2 is now idle for longest.
    const again = await start('t1', 30, oldest)
    await settle(again.jobId)
    const running = await start('t3')
    const extra = await start('t4')
    expect(stopped).toEqual([`t2 ${newer}`])
    expect(runtime.running).toEqual([oldest, running.jobId, extra.jobId])
  })

  it('running ones are never stopped for a start', async () => {
    const { runtime, start } = await setup({ maxSandboxes: 1 })
    await start('t1')
    await start('t2')
    expect(runtime.running).toHaveLength(2)
  })
})

describe('the output of a kept sandbox', () => {
  it('each run is saved; an unsaved one keeps the workspace when the sandbox stops', async () => {
    const saves: string[] = []
    const { provider, dirs, run, start, settle } = await setup({
      settle: async (jobId, output) => {
        saves.push(`${jobId} ${output}`)
        return { verified: saves.length > 1 }
      },
    })
    const id = await run('t1')
    const { jobId } = await start('t1', 30, id)
    await settle(jobId)
    expect(saves).toEqual([`${id} echo: go`, `${jobId} echo: go`])
    await provider.stop(id)
    expect(await exists(dirs[0]!)).toBe(true)
  })
})
