import { describe, it, expect } from 'vitest'
import { applyBudgetSchema } from './session-schema.js'
import { openTestDb } from './test-utils.js'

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

  it('adds the provider cap tables with INTEGER cost columns to a database that lacks them', () => {
    const db = openTestDb()
    applyBudgetSchema(db)
    const tables = ['budget_provider_caps', 'budget_provider_months', 'budget_cap_alerts']
    for (const table of tables) db.exec(`DROP TABLE IF EXISTS ${table}`)
    db.exec("INSERT INTO budget_ledger (scope, key, spent_micro) VALUES ('day', '2026-12-01', 7)")
    applyBudgetSchema(db)
    applyBudgetSchema(db)
    const cost = tables.map(t => columns(db, t).filter(c => c.name.endsWith('_micro')))
    expect(cost.map(c => c.length)).toEqual([1, 1, 2])
    expect(cost.flat().every(c => c.type === 'INTEGER')).toBe(true)
    expect(db.prepare('SELECT spent_micro AS n FROM budget_ledger').get()).toEqual({ n: 7 })
  })
})
