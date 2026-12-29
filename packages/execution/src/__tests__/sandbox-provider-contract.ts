import { describe, it, expect } from 'vitest'
import type { SandboxEvent, SandboxProvider } from '../sandbox-provider.js'

/** Drive a job to a clean terminal state (the interface only guarantees `stop`). */
type Complete = (provider: SandboxProvider, jobId: string) => Promise<void>

async function drain(provider: SandboxProvider, jobId: string): Promise<SandboxEvent[]> {
  const events: SandboxEvent[] = []
  for await (const event of provider.events(jobId)) events.push(event)
  return events
}

function lifecycleCases(makeProvider: () => SandboxProvider, complete: Complete): void {
  it('exercises the full lifecycle: start, send input, events, stop, result (AC-5)', async () => {
    const provider = makeProvider()
    const { jobId } = await provider.startJob({ channelId: 'C1', repo: 'o/r', prompt: 'go' })
    await provider.sendInput(jobId, 'hello')
    await provider.stop(jobId)

    const types = (await drain(provider, jobId)).map(e => e.type)
    expect(types[0]).toBe('started')
    expect(types).toContain('input-received')
    expect(types).toContain('output')
    expect(types.at(-1)).toBe('stopped')
    expect((await provider.result(jobId)).status).toBe('stopped')
  })

  it('completes a job cleanly and yields a completed result', async () => {
    const provider = makeProvider()
    const { jobId } = await provider.startJob({ channelId: 'C1', repo: 'o/r', prompt: 'go' })
    await provider.sendInput(jobId, 'one')
    await complete(provider, jobId)
    expect((await drain(provider, jobId)).at(-1)?.type).toBe('completed')
    expect((await provider.result(jobId)).status).toBe('completed')
  })
}

function guardCases(makeProvider: () => SandboxProvider): void {
  it('has no result before the job is terminal', async () => {
    const provider = makeProvider()
    const { jobId } = await provider.startJob({ channelId: 'C1', repo: 'o/r', prompt: 'go' })
    await expect(provider.result(jobId)).rejects.toThrow()
  })

  it('rejects operations on an unknown job', async () => {
    const provider = makeProvider()
    await expect(provider.result('no-such-job')).rejects.toThrow()
    await expect(provider.sendInput('no-such-job', 'x')).rejects.toThrow()
  })

  it('assigns distinct ids to concurrent jobs', async () => {
    const provider = makeProvider()
    const a = await provider.startJob({ channelId: 'C1', repo: 'o/r', prompt: 'a' })
    const b = await provider.startJob({ channelId: 'C2', repo: 'o/r', prompt: 'b' })
    expect(a.jobId).not.toBe(b.jobId)
  })
}

/**
 * Parameterized contract-shaped suite for the `SandboxProvider` interface
 * (ADR-004). Every provider — the in-memory fake now, `managed-agents` and
 * `docker-pi` later — runs this same suite to prove it honors the contract.
 */
export function runSandboxProviderContract(
  name: string,
  makeProvider: () => SandboxProvider,
  complete: Complete,
): void {
  describe(`SandboxProvider contract: ${name}`, () => {
    lifecycleCases(makeProvider, complete)
    guardCases(makeProvider)
  })
}

/** The part of the contract for providers that keep a thread's sandbox between its runs (#165). */
export function runKeptSandboxContract(
  name: string,
  makeProvider: () => SandboxProvider,
  complete: Complete,
): void {
  const request = { channelId: 'C1', repo: 'o/r', prompt: 'go' }
  const keep = { key: 'thread', minutes: 30 }

  describe(`kept sandbox contract: ${name}`, () => {
    it('keeps the sandbox of a completed run and continues it as another job', async () => {
      const provider = makeProvider()
      const first = await provider.startJob({ ...request, keep })
      expect(first.restored).toEqual({ state: 'new-sandbox', commit: 'c0ffee' })
      await complete(provider, first.jobId)
      await drain(provider, first.jobId)
      const { kept } = await provider.result(first.jobId)
      expect(kept).toBeDefined()

      const resume = { sandboxId: first.jobId, ...kept }
      const next = await provider.startJob({ ...request, keep: { ...keep, resume } })
      expect(['same-sandbox', 'same-session']).toContain(next.restored?.state)
      expect(next.jobId).not.toBe(first.jobId)
      await provider.stop(next.jobId)
      expect((await provider.result(next.jobId)).kept).toBeUndefined()
      expect((await provider.result(first.jobId)).status).toBe('completed')
    })

    it('keeps nothing it was not asked to keep', async () => {
      const provider = makeProvider()
      const { jobId, restored } = await provider.startJob(request)
      expect(restored).toBeUndefined()
      await complete(provider, jobId)
      await drain(provider, jobId)
      expect((await provider.result(jobId)).kept).toBeUndefined()
    })
  })
}
