import { describe, expect, it, vi } from 'vitest'
import { IdleStop, idleStopMs } from '../idle.js'
import { InMemoryStopStore, pollStops } from '../stop.js'

describe('pollStops', () => {
  it('stops each recorded thread once and clears it', async () => {
    const store = new InMemoryStopStore()
    await store.request({ channelId: 'C1', threadTs: '1.1' })
    await store.request({ channelId: 'C1', threadTs: '1.1' })
    const stop = vi.fn(async () => {})
    await pollStops(store, stop)
    await pollStops(store, stop)
    expect(stop).toHaveBeenCalledTimes(1)
    expect(stop).toHaveBeenCalledWith({ channelId: 'C1', threadTs: '1.1' })
  })

  it('keeps the record when the stop fails', async () => {
    const store = new InMemoryStopStore()
    await store.request({ channelId: 'C1', threadTs: '1.1' })
    await expect(
      pollStops(store, async () => {
        throw new Error('docker down')
      }),
    ).rejects.toThrow('docker down')
    expect(await store.pending()).toHaveLength(1)
  })
})

describe('IdleStop', () => {
  const setup = () => {
    let now = 0
    const shutdown = vi.fn()
    const idle = new IdleStop(5 * 60_000, shutdown, () => now)
    return { idle, shutdown, advance: (ms: number) => void (now += ms) }
  }

  it('shuts down once after idleStopMinutes with nothing active or queued', () => {
    const { idle, shutdown, advance } = setup()
    advance(4 * 60_000)
    idle.tick(false)
    expect(shutdown).not.toHaveBeenCalled()
    advance(60_000)
    idle.tick(false)
    idle.tick(false)
    expect(shutdown).toHaveBeenCalledTimes(1)
  })

  it('never shuts down while a run is active, and resets when it ends', () => {
    const { idle, shutdown, advance } = setup()
    idle.begin()
    advance(10 * 60_000)
    idle.tick(false)
    expect(shutdown).not.toHaveBeenCalled()
    idle.end()
    advance(4 * 60_000)
    idle.tick(false)
    expect(shutdown).not.toHaveBeenCalled()
    advance(60_000)
    idle.tick(false)
    expect(shutdown).toHaveBeenCalledTimes(1)
  })

  it('queued work resets the timer', () => {
    const { idle, shutdown, advance } = setup()
    advance(4 * 60_000)
    idle.tick(true)
    advance(4 * 60_000)
    idle.tick(false)
    expect(shutdown).not.toHaveBeenCalled()
  })

  it('reads minutes from env, default 5', () => {
    expect(idleStopMs({})).toBe(300_000)
    expect(idleStopMs({ IDLE_STOP_MINUTES: '2' })).toBe(120_000)
    expect(idleStopMs({ IDLE_STOP_MINUTES: 'x' })).toBe(300_000)
  })
})
