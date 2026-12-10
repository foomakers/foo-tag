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
})
