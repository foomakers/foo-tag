import { describe, expect, it } from 'vitest'
import { RunTracker } from '@learnn/execution'
import { Admission } from '../admission.js'
import { runSkillJob, type SkillJob, type SkillExecutor } from '../skills/dispatch.js'
import { RecordingPublisher } from '../test-utils/fake-skill-executor.js'
import { openTestDb, sessionStore } from '@learnn/storage-sqlite'

const ROOMY = { freeDiskBytes: 1e12, freeMemoryBytes: 1e12 }
const tick = () => new Promise<void>(r => setImmediate(r))
const skillJob = (threadTs: string, input = 'bad'): SkillJob =>
  ({ channelId: 'C1', threadTs, repo: 'r/r', skill: 'refine', input, grants: [] }) as SkillJob

function wire() {
  const publisher = new RecordingPublisher()
  const releaseFirst: Array<() => void> = []
  const executor: SkillExecutor = {
    run: input =>
      input.input === 'hold'
        ? new Promise(r => releaseFirst.push(() => r({ status: 'completed', output: 'ok' })))
        : input.input === 'good'
          ? Promise.resolve({ status: 'completed', output: 'the-answer' })
          : Promise.reject(new Error('docker down')),
  }
  const base = { executor, publisher, botName: 'tagbot' }
  const tracker = new RunTracker()
  const admission = new Admission<SkillJob>({
    store: sessionStore(openTestDb()),
    tracker,
    limits: { minDiskBytes: 0, minMemoryBytes: 0 },
    resources: () => ROOMY,
    start: (j, fromQueue) => runSkillJob(base, j.payload, fromQueue),
    cap: 1,
  })
  return { admission, publisher, releaseFirst, tracker }
}

const textsOf = (p: RecordingPublisher, t: string) =>
  p.replies.filter(r => r.threadTs === t).map(r => r.text)

describe('queued job whose start fails is not silently dropped (r0-1)', () => {
  it('W1 error reply follows "started" in the drained job thread', async () => {
    const { admission, publisher, releaseFirst } = wire()
    await admission.submit({ ref: 'a', kind: 'skill', payload: skillJob('T1', 'hold') })
    expect(
      (await admission.submit({ ref: 'b', kind: 'skill', payload: skillJob('T2') })).kind,
    ).toBe('queued')
    releaseFirst[0]?.()
    await tick()
    await tick()
    const t2 = textsOf(publisher, 'T2')
    expect(t2[0]).toContain('started')
    expect(t2.length).toBeGreaterThanOrEqual(2)
    expect(t2.slice(1).join('\n')).toMatch(/error|wrong|fail|couldn/i)
    expect(await admission.queuedCount()).toBe(0)
  })

  it('r2-6 gives an immediate failure the same safe error without a queued notice', async () => {
    const g = wire()
    const out = await g.admission.submit({ ref: 'z', kind: 'skill', payload: skillJob('T9', 'y') })
    if (out.kind !== 'started') throw new Error('expected started')
    await out.done
    expect(textsOf(g.publisher, 'T9')).toEqual([expect.stringContaining("couldn't")])
    expect(textsOf(g.publisher, 'T9')[0]).not.toContain('docker down')
  })

  it('C2 queued job that succeeds gets "started" then its answer and no error reply', async () => {
    const { admission, publisher, releaseFirst } = wire()
    await admission.submit({ ref: 'a', kind: 'skill', payload: skillJob('T1', 'hold') })
    await admission.submit({ ref: 'b', kind: 'skill', payload: skillJob('T2', 'good') })
    releaseFirst[0]?.()
    await tick()
    await tick()
    const t2 = textsOf(publisher, 'T2')
    expect(t2).toHaveLength(2)
    expect(t2[0]).toContain('started')
    expect(t2[1]).toContain('the-answer')
    expect(t2.join('\n')).not.toMatch(/went wrong|error|couldn/i)
    expect(await admission.queuedCount()).toBe(0)
  })

  it('W2 a failing drained head does not stall the next queued job', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (e: unknown) => unhandled.push(e)
    process.on('unhandledRejection', onUnhandled)
    try {
      const { admission, publisher, releaseFirst, tracker } = wire()
      await admission.submit({ ref: 'a', kind: 'skill', payload: skillJob('T1', 'hold') })
      await admission.submit({ ref: 'b', kind: 'skill', payload: skillJob('T2', 'bad') })
      await admission.submit({ ref: 'c', kind: 'skill', payload: skillJob('T3', 'good') })
      releaseFirst[0]?.()
      for (let i = 0; i < 5; i++) await tick()
      const t2 = textsOf(publisher, 'T2')
      expect(t2[0]).toContain('started')
      expect(t2.length).toBeGreaterThanOrEqual(2)
      expect(t2.slice(1).join('\n')).toMatch(/error|wrong|fail|couldn/i)
      const t3 = textsOf(publisher, 'T3')
      expect(t3[0]).toContain('started')
      expect(t3[1]).toContain('the-answer')
      expect(await admission.queuedCount()).toBe(0)
      expect(tracker.counts().skill).toBe(0)
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })
})
