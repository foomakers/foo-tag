import { describe, it, expect } from 'vitest'
import { presentAtCapacity, presentQueued, presentQueuedStarted } from '../present.js'

describe('admission presentation', () => {
  it('shows the queue position', () => {
    expect(presentQueued(3)).toContain('Queued, position 3')
  })
  it('tells a queued job started', () => {
    expect(presentQueuedStarted()).toContain('started')
  })
  it('states capacity visibly, not a silent drop', () => {
    expect(presentAtCapacity()).toContain('at capacity')
  })
})
