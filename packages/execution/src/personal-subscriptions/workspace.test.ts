import { expect, it } from 'vitest'
import { DockerLifecycle } from '../docker-pi/docker-lifecycle.js'
import { FakeDockerRuntime } from '../test-utils/index.js'
import { runPersonalWorkspace } from './workspace.js'

const spec = {
  image: 'sha256:' + 'b'.repeat(64),
  workspaceDir: '/data/jobs/offline',
  trustedHome: '/provider/offline',
  command: ['node', '-e', 'process.stdin.resume()'],
}

it('starts broker activity only after workspace isolation succeeds and removes the job on completion', async () => {
  const runtime = new FakeDockerRuntime()
  const lifecycle = new DockerLifecycle(runtime)
  const signal = new AbortController().signal
  let brokerCalls = 0
  const run = () =>
    runPersonalWorkspace(lifecycle, spec, signal, async () => {
      brokerCalls++
      expect(runtime.running).toHaveLength(1)
      return true
    })

  runtime.tamper = actual => ({ ...actual, networkMode: 'bridge' })
  await expect(run()).resolves.toBe(false)
  expect(brokerCalls).toBe(0)
  expect(runtime.running).toEqual([])

  runtime.tamper = actual => actual
  await expect(run()).resolves.toBe(true)
  expect(brokerCalls).toBe(1)
  expect(runtime.running).toEqual([])
})

it('tears down the workspace on disconnect even before broker work settles', async () => {
  const abort = new AbortController()
  const open = Promise.withResolvers<void>()
  const release = Promise.withResolvers<boolean>()
  const stopped = Promise.withResolvers<void>()
  class RecordingRuntime extends FakeDockerRuntime {
    override async remove(id: string) {
      await super.remove(id)
      stopped.resolve()
    }
  }
  const recording = new RecordingRuntime()
  const run = runPersonalWorkspace(new DockerLifecycle(recording), spec, abort.signal, async () => {
    open.resolve()
    return release.promise
  })
  await open.promise
  abort.abort()
  await stopped.promise
  expect(recording.running).toEqual([])
  release.resolve(true)
  await expect(run).resolves.toBe(false)
})
