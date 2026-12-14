import { describe, it, expect } from 'vitest'
import { RunTracker } from '../run-tracker.js'

describe('RunTracker', () => {
  it('counts skill and coordinator runs separately', () => {
    const t = new RunTracker()
    t.begin('skill')
    t.begin('skill')
    t.begin('coordinator')
    expect(t.counts()).toEqual({ skill: 2, coordinator: 1 })
  })

  it('release frees one slot and is idempotent', () => {
    const t = new RunTracker()
    const a = t.begin('skill')
    t.begin('skill')
    a()
    a()
    expect(t.counts()).toEqual({ skill: 1, coordinator: 0 })
  })

  it('r1-4 releases exactly once when publishing the count fails', () => {
    const tracker = new RunTracker()
    let active = 0
    let busy = false
    tracker.onSkillCount(n => {
      if (busy) throw new Error('writer busy')
      active = n
    })
    const finish = tracker.begin('skill')
    tracker.begin('skill')
    busy = true
    finish()
    expect(tracker.counts().skill).toBe(1)
    busy = false
    finish()
    const last = tracker.begin('skill')
    expect(active).toBe(2)
    last()
    expect(tracker.counts().skill).toBe(1)
  })

  it('r5-1 publishes skill + conversation sandboxes as the gauge', () => {
    const tracker = new RunTracker()
    const seen: number[] = []
    tracker.onSkillCount(n => seen.push(n))
    const skill = tracker.begin('skill')
    const conv = tracker.beginConversation()
    expect(seen.at(-1)).toBe(2)
    skill()
    expect(seen.at(-1)).toBe(1)
    conv()
    expect(seen.at(-1)).toBe(0)
  })
})
