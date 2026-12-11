import { fakeModelProxy } from '../test-utils/fake-model-proxy.js'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FakeDockerRuntime } from '../test-utils/index.js'
import { DockerLifecycle } from './docker-lifecycle.js'
import { DockerPiSandboxProvider } from './provider.js'

let root: string
let ws = ''
let unhandled: unknown[]
const onUnhandled = (e: unknown) => unhandled.push(e)

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'r2g1-'))
  unhandled = []
  ws = ''
  process.on('unhandledRejection', onUnhandled)
})

afterEach(() => {
  process.off('unhandledRejection', onUnhandled)
  if (existsSync(join(ws, 'd'))) chmodSync(join(ws, 'd'), 0o755)
  rmSync(root, { recursive: true, force: true })
})

function setup() {
  const runtime = new FakeDockerRuntime()
  const provider = new DockerPiSandboxProvider({
    modelProxy: fakeModelProxy,
    lifecycle: new DockerLifecycle(runtime),
    resolveMount: async () => ({ commit: 'c', skills: [] }),
    prepareWorkspace: async () => {
      ws = join(root, 'job')
      mkdirSync(ws)
      return ws
    },
    image: 'learnn/pi:1.4.0',
    sockets: [],
    stopTimeoutMs: 50,
  })
  // the agent leaves an entry the coordinator cannot unlink
  const poison = () => {
    mkdirSync(join(ws, 'd'))
    writeFileSync(join(ws, 'd', 'f'), 'x')
    chmodSync(join(ws, 'd'), 0o555)
  }
  return { runtime, provider, poison }
}

describe('workspace disposal never throws out of reap/pump (r1-4)', () => {
  it('completed job with a non-removable workspace entry: result completed, no unhandled rejection', async () => {
    const { runtime, provider, poison } = setup()
    const { jobId } = await provider.startJob({ channelId: 'C1', repo: 'o/r', prompt: 'go' })
    poison()
    runtime.pis.get(jobId)!.settle()
    await vi.waitFor(async () => {
      expect((await provider.result(jobId)).status).toBe('completed')
      expect(runtime.running).toEqual([])
    })
    await vi.waitFor(() => expect(existsSync(ws)).toBe(false))
    await new Promise(r => setTimeout(r, 100))
    expect(unhandled).toEqual([])
  })

  it('stop() resolves and the job reports stopped when disposal cannot remove an entry', async () => {
    const { runtime, provider, poison } = setup()
    const { jobId } = await provider.startJob({ channelId: 'C1', repo: 'o/r', prompt: 'go' })
    poison()
    await expect(provider.stop(jobId)).resolves.toBeUndefined()
    expect((await provider.result(jobId)).status).toBe('stopped')
    expect(runtime.running).toEqual([])
    await vi.waitFor(() => expect(existsSync(ws)).toBe(false))
    await new Promise(r => setTimeout(r, 100))
    expect(unhandled).toEqual([])
  })

  it('control: a removable workspace is still removed on completion', async () => {
    const { runtime, provider } = setup()
    const { jobId } = await provider.startJob({ channelId: 'C1', repo: 'o/r', prompt: 'go' })
    runtime.pis.get(jobId)!.settle()
    await vi.waitFor(() => expect(existsSync(ws)).toBe(false))
    expect(unhandled).toEqual([])
  })
})
