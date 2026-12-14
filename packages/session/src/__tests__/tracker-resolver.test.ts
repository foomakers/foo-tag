import { describe, it, expect } from 'vitest'
import type { DeclaredTracker } from '@learnn/connectors'
import type { TrackerId } from '@learnn/shared'
import { resolveTracker, rememberTracker, routeRefinement } from '../tracker-resolver.js'

const ctx = { teamId: 'T', channelId: 'C', repoRoot: '/r' }
function deps(declared: DeclaredTracker, memory?: TrackerId) {
  const mem = new Map<string, TrackerId>(memory ? [['T/C', memory]] : [])
  let asked = 0
  return {
    d: {
      readDeclared: () => declared,
      remembered: {
        get: (t: string, c: string) => mem.get(`${t}/${c}`),
        set: (t: string, c: string, v: TrackerId) => void mem.set(`${t}/${c}`, v),
      },
      ask: () => void asked++,
    },
    asked: () => asked,
  }
}

describe('resolveTracker', () => {
  it('declared wins, no question', () => {
    const x = deps('github')
    expect(resolveTracker(x.d, ctx)).toEqual({ kind: 'declared', tracker: 'github' })
    expect(x.asked()).toBe(0)
  })
  it('declaration wins over a stale remembered answer', () => {
    expect(resolveTracker(deps('github', 'linear').d, ctx)).toEqual({
      kind: 'declared',
      tracker: 'github',
    })
  })
  it('undeclared + unanswered → ask and hold', () => {
    const x = deps('none')
    expect(resolveTracker(x.d, ctx)).toEqual({ kind: 'ask' })
    expect(x.asked()).toBe(1)
  })
  it('answer is remembered and reused with no new question', () => {
    const x = deps('none')
    resolveTracker(x.d, ctx)
    rememberTracker(x.d, ctx, 'linear')
    expect(resolveTracker(x.d, ctx)).toEqual({ kind: 'remembered', tracker: 'linear' })
    expect(x.asked()).toBe(1)
  })
  it('unreadable falls through to the question, never a guess', () => {
    const x = deps('unreadable')
    expect(resolveTracker(x.d, ctx)).toEqual({ kind: 'ask' })
  })
  it('unreadable still honours a remembered answer', () => {
    expect(resolveTracker(deps('unreadable', 'github').d, ctx)).toEqual({
      kind: 'remembered',
      tracker: 'github',
    })
  })
})

describe('routeRefinement', () => {
  it('github writes, linear unavailable, ask holds', () => {
    expect(routeRefinement({ kind: 'declared', tracker: 'github' })).toEqual({
      kind: 'write',
      tracker: 'github',
    })
    expect(routeRefinement({ kind: 'remembered', tracker: 'linear' })).toMatchObject({
      kind: 'unavailable',
      tracker: 'linear',
    })
    expect(routeRefinement({ kind: 'ask' })).toEqual({ kind: 'hold' })
  })
})
