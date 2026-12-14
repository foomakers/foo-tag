import { describe, it, expect } from 'vitest'
import { openTestDb } from '@learnn/shared/test-utils'
import { applyBudgetSchema } from './schema.js'

const columns = (db: ReturnType<typeof openTestDb>, table: string) =>
  db.prepare(`PRAGMA table_info(${table})`).all() as { name: string; type: string }[]

describe('budget schema', () => {
  it('creates ledger, blocks, limits and tariffs idempotently', () => {
    const db = openTestDb()
    applyBudgetSchema(db)
    applyBudgetSchema(db)
    const tables = db
      .prepare(`SELECT name FROM sqlite_master WHERE type='table'`)
      .all()
      .map(r => (r as { name: string }).name)
    expect(tables).toEqual(
      expect.arrayContaining(['budget_ledger', 'blocks', 'budget_limits', 'budget_tariffs']),
    )
  })

  it('stores every cost column as INTEGER, never a float', () => {
    const db = openTestDb()
    applyBudgetSchema(db)
    const cost = [
      ...columns(db, 'budget_ledger'),
      ...columns(db, 'budget_limits'),
      ...columns(db, 'budget_tariffs'),
    ].filter(c => c.name.endsWith('micro') || c.name.includes('micro_'))
    expect(cost.length).toBe(4)
    expect(cost.every(c => c.type === 'INTEGER')).toBe(true)
  })

  it('leaves existing tables intact', () => {
    const db = openTestDb()
    db.exec(
      "INSERT INTO inputs (team_id, channel_id, event_id, thread_ts, text) VALUES ('T','C','E','1','x')",
    )
    applyBudgetSchema(db)
    expect(db.prepare('SELECT count(*) AS n FROM inputs').get()).toEqual({ n: 1 })
  })
})
