import { describe, it, expect } from 'vitest'
import type { DeclaredTracker } from '@learnn/connectors'
import type { TrackerId } from '@learnn/shared'
import { resolveTracker, rememberTracker, routeRefinement } from '../tracker-resolver.js'

const ctx = { teamId: 'T', channelId: 'C', repo: 'org/web', repoRoot: '/r' }
function deps(declared: DeclaredTracker, memory?: TrackerId) {
  const mem = new Map<string, TrackerId>(memory ? [['T/C/org/web', memory]] : [])
  let asked = 0
  return {
    d: {
      readDeclared: () => declared,
      remembered: {
        get: async (t: string, c: string, r: string) => mem.get(`${t}/${c}/${r}`),
        set: async (t: string, c: string, r: string, v: TrackerId) =>
          void mem.set(`${t}/${c}/${r}`, v),
      },
      ask: () => void asked++,
    },
    asked: () => asked,
  }
}

describe('resolveTracker', () => {
  it('declared wins, no question', async () => {
    const x = deps('github')
    expect(await resolveTracker(x.d, ctx)).toEqual({ kind: 'declared', tracker: 'github' })
    expect(x.asked()).toBe(0)
  })
  it('declaration wins over a stale remembered answer', async () => {
    expect(await resolveTracker(deps('github', 'linear').d, ctx)).toEqual({
      kind: 'declared',
      tracker: 'github',
    })
  })
  it('undeclared + unanswered → ask and hold', async () => {
    const x = deps('none')
    expect(await resolveTracker(x.d, ctx)).toEqual({ kind: 'ask' })
    expect(x.asked()).toBe(1)
  })
  it('answer is remembered and reused with no new question', async () => {
    const x = deps('none')
    await resolveTracker(x.d, ctx)
    await rememberTracker(x.d, ctx, 'linear')
    expect(await resolveTracker(x.d, ctx)).toEqual({ kind: 'remembered', tracker: 'linear' })
    expect(x.asked()).toBe(1)
  })
  it('an answer given for another repository of the channel is not reused', async () => {
    const x = deps('none', 'github')
    expect(await resolveTracker(x.d, { ...ctx, repo: 'org/api' })).toEqual({ kind: 'ask' })
    expect(x.asked()).toBe(1)
  })
  it('unreadable falls through to the question, never a guess', async () => {
    const x = deps('unreadable')
    expect(await resolveTracker(x.d, ctx)).toEqual({ kind: 'ask' })
  })
  it('unreadable still honours a remembered answer', async () => {
    expect(await resolveTracker(deps('unreadable', 'github').d, ctx)).toEqual({
      kind: 'remembered',
      tracker: 'github',
    })
  })
})

describe('routeRefinement', () => {
  it('declared trackers write, ask holds', async () => {
    expect(routeRefinement({ kind: 'declared', tracker: 'github' })).toEqual({
      kind: 'write',
      tracker: 'github',
    })
    expect(routeRefinement({ kind: 'remembered', tracker: 'linear' })).toEqual({
      kind: 'write',
      tracker: 'linear',
    })
    expect(routeRefinement({ kind: 'ask' })).toEqual({ kind: 'hold' })
  })
})
