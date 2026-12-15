import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fakeProviderProxies } from '../test-utils/fake-model-proxy.js'
import { FakeDockerRuntime } from '../test-utils/index.js'
import { DockerLifecycle } from './docker-lifecycle.js'
import { DockerPiSandboxProvider } from './provider.js'

let root = ''
afterEach(() => rmSync(root, { recursive: true, force: true }))

function setup(settle: (jobId: string, output: string) => Promise<{ verified: boolean }>) {
  root = mkdtempSync(join(tmpdir(), 'settle-'))
  const ws = join(root, 'job')
  const runtime = new FakeDockerRuntime()
  const provider = new DockerPiSandboxProvider({
    ...fakeProviderProxies(),
    lifecycle: new DockerLifecycle(runtime),
    resolveMount: async () => ({ commit: 'c', skills: [] }),
    prepareWorkspace: async () => {
      mkdirSync(ws)
      return ws
    },
    image: 'learnn/pi:1.4.0',
    stopTimeoutMs: 50,
    settle,
  })
  return { runtime, provider, ws }
}

describe('docker-pi settles the workspace through settleWorkspace', () => {
  it('keeps the workspace when the save is not verified', async () => {
    const settle = vi.fn(async () => ({ verified: false }))
    const { runtime, provider, ws } = setup(settle)
    const { jobId } = await provider.startJob({ channelId: 'C1', repo: 'o/r', prompt: 'go' })
    runtime.pis.get(jobId)!.settle()
    await vi.waitFor(async () => expect((await provider.result(jobId)).status).toBe('completed'))
    expect(settle).toHaveBeenCalledWith(jobId, expect.any(String))
    expect(existsSync(ws)).toBe(true)
  })

  it('keeps the workspace when the save throws', async () => {
    const { runtime, provider, ws } = setup(async () => {
      throw new Error('store down')
    })
    const { jobId } = await provider.startJob({ channelId: 'C1', repo: 'o/r', prompt: 'go' })
    runtime.pis.get(jobId)!.settle()
    await vi.waitFor(async () => expect((await provider.result(jobId)).status).toBe('completed'))
    expect(existsSync(ws)).toBe(true)
  })

  it('removes the workspace after a verified save', async () => {
    const { runtime, provider, ws } = setup(async () => ({ verified: true }))
    const { jobId } = await provider.startJob({ channelId: 'C1', repo: 'o/r', prompt: 'go' })
    runtime.pis.get(jobId)!.settle()
    await vi.waitFor(() => expect(existsSync(ws)).toBe(false))
  })
})
