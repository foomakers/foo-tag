import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { format } from 'node:util'
import { expect, it, onTestFinished, vi } from 'vitest'
import { fakeModelProxy } from '../test-utils/fake-model-proxy.js'
import { FakeDockerRuntime, type FakePiRpc } from '../test-utils/fake-pi-rpc.js'
import { DockerLifecycle, FailClosedError } from './docker-lifecycle.js'
import { DockerPiSandboxProvider } from './provider.js'

const request = { channelId: 'C1', repo: 'o/r', prompt: 'go' }
const deadline = 317
const closeError = new Error('injected lease close E_417')
const outcomes = {
  settle: (pi: FakePiRpc) => pi.settle(),
  aborted: (pi: FakePiRpc) => pi.emit({ type: 'agent_settled', aborted: true }),
  rejected: (pi: FakePiRpc) =>
    pi.emit({ type: 'response', success: false, error: 'request refused' }),
  crash: (pi: FakePiRpc) => pi.crash(),
}

function setup(clean = false) {
  const workspace = mkdtempSync(join(tmpdir(), 'lease-cleanup-'))
  const runtime = new FakeDockerRuntime()
  const unhandled: unknown[] = []
  const diagnostics: string[] = []
  const capture = (...args: unknown[]) => {
    diagnostics.push(format(...args))
  }
  vi.spyOn(console, 'error').mockImplementation(capture)
  vi.spyOn(console, 'warn').mockImplementation(capture)
  const onUnhandled = (reason: unknown) => unhandled.push(reason)
  process.on('unhandledRejection', onUnhandled)
  onTestFinished(() => {
    process.off('unhandledRejection', onUnhandled)
    vi.restoreAllMocks()
    vi.useRealTimers()
    rmSync(workspace, { recursive: true, force: true })
  })
  // Stop and reap share the real lease's memoized close outcome.
  let closing: Promise<void> | undefined
  const close = vi.fn(() => (closing ??= clean ? Promise.resolve() : Promise.reject(closeError)))
  const open = vi.fn(async () => ({ ...(await fakeModelProxy.open()), close }))
  const provider = new DockerPiSandboxProvider({
    lifecycle: new DockerLifecycle(runtime),
    modelProxy: { open },
    resolveMount: async () => ({ commit: 'c', skills: [] }),
    prepareWorkspace: async () => workspace,
    image: 'fixture',
    sockets: [],
    stopTimeoutMs: deadline,
  })
  async function checkDisposal() {
    await vi.waitFor(() => expect(existsSync(workspace)).toBe(false))
    await setImmediate()
    expect(runtime.running).toEqual([])
    expect.soft(unhandled).toEqual([])
  }
  function checkReport() {
    if (clean) expect(diagnostics).toEqual([])
    else expect(diagnostics.join('\n')).toContain(closeError.message)
  }
  return { runtime, provider, open, close, checkReport, checkDisposal }
}

it('open-control disposes the workspace when no lease was acquired', async () => {
  const { provider, open, close, checkDisposal } = setup()
  const original = new Error('open refused')
  open.mockRejectedValueOnce(original)
  await expect(provider.startJob(request)).rejects.toBe(original)
  expect(close).not.toHaveBeenCalled()
  await checkDisposal()
})

async function startup(stage: 'launch' | 'prompt', clean: boolean) {
  const { provider, runtime, close, checkDisposal, checkReport } = setup(clean)
  // DockerLifecycle propagates an existing FailClosedError after removing its container.
  const original = new FailClosedError('attach-failed', 'startup fixture')
  if (stage === 'launch') runtime.attachError = original
  else {
    const attach = runtime.attach.bind(runtime)
    vi.spyOn(runtime, 'attach').mockImplementationOnce(async id => {
      const stdio = await attach(id)
      vi.spyOn(stdio, 'write').mockImplementationOnce(() => {
        throw original
      })
      return stdio
    })
  }
  const outcome = await provider.startJob(request).catch((e: unknown) => e)
  expect.soft(outcome).toBe(original)
  expect(close).toHaveBeenCalled()
  expect(runtime.created).toHaveLength(1)
  expect(runtime.removed).toContain(runtime.created[0]!.id)
  await checkDisposal()
  checkReport()
}

type Fixture = ReturnType<typeof setup>
async function checkResult(
  ctx: Fixture,
  jobId: string,
  status: 'failed' | 'completed' | 'stopped',
) {
  const events = []
  for await (const event of ctx.provider.events(jobId)) events.push(event.type)
  expect(events).toEqual([
    'started',
    'input-received',
    'output',
    ...(status === 'failed' ? [] : [status]),
  ])
  expect(await ctx.provider.result(jobId)).toEqual({ jobId, status, output: 'echo: go' })
  await ctx.checkDisposal()
  expect(ctx.close).toHaveBeenCalled()
  ctx.checkReport()
}

async function terminal(exit: keyof typeof outcomes, clean: boolean) {
  const ctx = setup(clean)
  const { jobId } = await ctx.provider.startJob(request)
  outcomes[exit](ctx.runtime.pis.get(jobId)!)
  await checkResult(ctx, jobId, exit === 'settle' ? 'completed' : 'failed')
}

type StopReply = 'settle' | 'aborted' | 'rejected' | 'silent' | 'throws'
async function stop(reply: StopReply, clean: boolean) {
  const ctx = setup(clean)
  const { jobId } = await ctx.provider.startJob(request)
  const pi = ctx.runtime.pis.get(jobId)!
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  let revokedAtWrite = false
  const write = vi.spyOn(pi, 'write').mockImplementation(() => {
    revokedAtWrite = ctx.close.mock.calls.length > 0
    if (reply === 'throws') throw new Error('abort write refused')
  })
  let finished = false
  const stopped = ctx.provider
    .stop(jobId)
    .catch((error: unknown) => error)
    .finally(() => {
      finished = true
    })
  await setImmediate()
  expect(write.mock.calls.map(([line]) => JSON.parse(line))).toEqual([{ type: 'abort' }])
  expect(revokedAtWrite).toBe(true)
  await vi.advanceTimersByTimeAsync(deadline - 1)
  expect(finished).toBe(false)
  expect(pi.closed).toBe(false)
  expect(ctx.runtime.running).toEqual([jobId])
  if (reply === 'silent' || reply === 'throws') await vi.advanceTimersByTimeAsync(1)
  else outcomes[reply](pi)
  // With the clock held here a graceful stop cannot use the deadline as a fallback.
  expect.soft(await stopped).toBeUndefined()
  vi.useRealTimers()
  await checkResult(ctx, jobId, 'stopped')
}

for (const clean of [false, true]) {
  const prefix = clean ? 'close-control ' : ''
  it.each(['launch', 'prompt'] as const)(
    prefix + '%s-start preserves the startup error',
    async stage => startup(stage, clean),
  )
  it.each(['settle', 'aborted', 'rejected', 'crash'] as const)(
    prefix + '%s-exit preserves the job result',
    async exit => terminal(exit, clean),
  )
  it.each(['settle', 'aborted', 'rejected'] as const)(
    prefix + 'stop-exit %s before deadline',
    async reply => stop(reply, clean),
  )
  it.each(['silent', 'throws'] as const)(prefix + 'timeout-exit %s at deadline', async reply =>
    stop(reply, clean),
  )
}
