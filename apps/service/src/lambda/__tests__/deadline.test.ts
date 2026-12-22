import { describe, expect, it } from 'vitest'
import { withDeadline } from '../deadline.js'

const never = () => new Promise<void>(() => {})

describe('withDeadline', () => {
  it('returns finished and never calls onDeadline when the run ends in time', async () => {
    const calls: string[] = []
    const outcome = await withDeadline({
      remainingMs: 1000,
      marginMs: 100,
      run: async () => void calls.push('run'),
      onDeadline: async () => void calls.push('deadline'),
    })
    expect(outcome).toBe('finished')
    expect(calls).toEqual(['run'])
  })

  it('stops the run and reports too-long before the invocation would time out (AC5)', async () => {
    const calls: string[] = []
    const started = Date.now()
    const outcome = await withDeadline({
      remainingMs: 120,
      marginMs: 100,
      run: never,
      onDeadline: async () => void calls.push('deadline'),
    })
    expect(outcome).toBe('too-long')
    expect(calls).toEqual(['deadline'])
    expect(Date.now() - started).toBeLessThan(120)
  })

  it('fires at once when the margin already exceeds the remaining time', async () => {
    const outcome = await withDeadline({
      remainingMs: 50,
      marginMs: 100,
      run: never,
      onDeadline: async () => {},
    })
    expect(outcome).toBe('too-long')
  })

  it('propagates a run failure (redelivery) without calling onDeadline', async () => {
    let fired = false
    await expect(
      withDeadline({
        remainingMs: 1000,
        marginMs: 0,
        run: async () => {
          throw new Error('boom')
        },
        onDeadline: async () => void (fired = true),
      }),
    ).rejects.toThrow('boom')
    expect(fired).toBe(false)
  })

  it('swallows a late failure of the abandoned run', async () => {
    let fail!: (e: Error) => void
    const run = () => new Promise<void>((_, reject) => void (fail = reject))
    const outcome = await withDeadline({
      remainingMs: 10,
      marginMs: 0,
      run,
      onDeadline: async () => {},
    })
    expect(outcome).toBe('too-long')
    fail(new Error('late'))
    await new Promise(r => setTimeout(r, 5))
  })

  it('still reports when the stop itself fails', async () => {
    const calls: string[] = []
    const outcome = await withDeadline({
      remainingMs: 10,
      marginMs: 0,
      run: never,
      onDeadline: async () => {
        calls.push('deadline')
        throw new Error('stop failed')
      },
    })
    expect(outcome).toBe('too-long')
    expect(calls).toEqual(['deadline'])
  })
})
