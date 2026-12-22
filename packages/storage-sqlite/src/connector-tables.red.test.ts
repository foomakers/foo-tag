import { describe, it, expect } from 'vitest'
import { openDb } from './open.js'

// r1-g4 / r0-3: production openDb must apply the connector tables (no explicit migration call).
const tables = (db: ReturnType<typeof openDb>): string[] =>
  (
    db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as { name: string }[]
  ).map(r => r.name)

describe('openDb connector schema (r0-3)', () => {
  it('r1-g4-w13: a freshly opened db has connector_state and connector_queue', () => {
    const names = tables(openDb(':memory:'))
    expect(names).toContain('connector_state')
    expect(names).toContain('connector_queue')
  })

  it('r1-g4-c2: existing raw_events and inputs tables are still created', () => {
    const names = tables(openDb(':memory:'))
    expect(names).toContain('raw_events')
    expect(names).toContain('inputs')
  })
})
