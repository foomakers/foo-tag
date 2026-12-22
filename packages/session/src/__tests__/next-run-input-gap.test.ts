import { describe, it, expect } from 'vitest'
import type { PendingInputs } from '@learnn/collaboration'
import { ThreadRuns } from '../next-run-input.js'

const event = {
  teamId: 'T',
  channelId: 'C',
  eventId: 'E1',
  userId: 'U',
  ts: '1.1',
  text: 't',
  threadTs: '1.0',
}
const input = { eventId: 'E2', authorId: 'U', messageTs: '1.2', text: 'late' }

describe('ThreadRuns drain (F-2)', () => {
  it('delivers a reply queued while the final takeNext is in flight', async () => {
    let calls = 0
    const pending = {
      async takeNext() {
        calls++
        if (calls === 1) {
          // reply sees the live run and queues behind it, after this empty read
          expect(runs.activeJobId('C', '1.0', 'T')).toBeDefined()
          await Promise.resolve()
          return undefined
        }
        return calls === 2 ? input : undefined
      },
    } as unknown as PendingInputs
    const runs: ThreadRuns = new ThreadRuns(pending)
    const delivered: string[] = []
    await runs.drain(event, 'J1', async e => void delivered.push(e.text))
    expect(delivered).toEqual(['late'])
    expect(runs.activeJobId('C', '1.0', 'T')).toBeUndefined()
  })

  it('keeps a concurrent run claim made during the re-check (F-6)', async () => {
    let calls = 0
    let release!: () => void
    const gate = new Promise<void>(r => (release = r))
    let second: Promise<void> | undefined
    const pending = {
      async takeNext() {
        calls++
        if (calls === 2) {
          // thread looks idle here: a new run claims it while the re-check is in flight
          second = runs.run({ ...event, eventId: 'E9', inputId: 9 }, async () => {})
        }
        return undefined
      },
      append: () => gate,
    } as unknown as PendingInputs
    const runs: ThreadRuns = new ThreadRuns(pending)
    await runs.drain(event, 'J1', async () => {})
    expect(runs.activeJobId('C', '1.0', 'T')).toBe(JSON.stringify(['T', 'C', 'E9']))
    release()
    await second
    expect(runs.activeJobId('C', '1.0', 'T')).toBeUndefined()
  })

  it('releases an input leased by the re-check when another run claimed the thread (F-7)', async () => {
    let calls = 0
    const released: unknown[] = []
    const delivered: string[] = []
    const leased = { eventId: 'E5', text: 'late' }
    const pending = {
      async takeNext() {
        calls++
        if (calls === 2) {
          runs.run({ ...event, eventId: 'E9', inputId: 9 }, async () => {})
          return leased
        }
        return undefined
      },
      append: () => new Promise<void>(() => {}),
      release: async (i: unknown) => (released.push(i), false),
    } as unknown as PendingInputs
    const runs: ThreadRuns = new ThreadRuns(pending)
    await runs.drain(event, 'J1', async e => void delivered.push(e.text))
    expect(delivered).toEqual([])
    expect(released).toEqual([leased])
  })
})
