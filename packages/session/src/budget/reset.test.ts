import { describe, it, expect } from 'vitest'
import { dayKey, sweepBudgetBlocks } from './reset.js'
import { openTestDb, sessionStore } from '@learnn/storage-sqlite'

describe('dayKey (Europe/Rome)', () => {
  it('rolls at Rome midnight in winter (UTC+1)', async () => {
    expect(dayKey(new Date('2026-01-10T22:59:59Z'))).toBe('2026-01-10')
    expect(dayKey(new Date('2026-01-10T23:00:00Z'))).toBe('2026-01-11')
  })
  it('rolls at Rome midnight in summer (UTC+2)', async () => {
    expect(dayKey(new Date('2026-07-10T21:59:59Z'))).toBe('2026-07-10')
    expect(dayKey(new Date('2026-07-10T22:00:00Z'))).toBe('2026-07-11')
  })
  it('is correct across the DST change (2026-03-29 is 23h long)', async () => {
    expect(dayKey(new Date('2026-03-28T22:59:59Z'))).toBe('2026-03-28')
    expect(dayKey(new Date('2026-03-28T23:00:00Z'))).toBe('2026-03-29')
    expect(dayKey(new Date('2026-03-29T21:59:59Z'))).toBe('2026-03-29')
    expect(dayKey(new Date('2026-03-29T22:00:00Z'))).toBe('2026-03-30')
  })
})

describe('sweepBudgetBlocks', () => {
  const seed = () => {
    const db = openTestDb()
    sessionStore(db)
    const ins = db.prepare(
      `INSERT INTO blocks (type, scope, reason, day) VALUES (?, 's', 'r', '2026-03-10')`,
    )
    for (const t of ['budget', 'manual_stop', 'policy', 'question', 'uncertain_operation'])
      ins.run(t)
    return db
  }
  const active = (db: ReturnType<typeof seed>) =>
    (
      db.prepare('SELECT type FROM blocks WHERE cleared_at IS NULL ORDER BY id').all() as {
        type: string
      }[]
    ).map(r => r.type)

  it('keeps the budget block until Rome midnight', async () => {
    const db = seed()
    expect(await sweepBudgetBlocks(sessionStore(db), new Date('2026-03-10T22:59:59Z'))).toBe(0)
    expect(active(db)).toContain('budget')
  })
  it('clears only the budget block after midnight; other types untouched', async () => {
    const db = seed()
    expect(await sweepBudgetBlocks(sessionStore(db), new Date('2026-03-10T23:00:00Z'))).toBe(1)
    expect(active(db)).toEqual(['manual_stop', 'policy', 'question', 'uncertain_operation'])
  })
})
