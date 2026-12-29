import Database from 'better-sqlite3'
import { expect, it } from 'vitest'
import { connectorsStore, CONNECTOR_MIGRATIONS } from './connectors.js'

const call = {
  channelId: 'C1',
  threadTs: '100.1',
  userId: 'U1',
  connector: 'linear',
  tool: 'ListIssues',
  outcome: 'ok',
  at: '2026-01-01T00:00:00.000Z',
} as const

it('adds the audit table to an existing database without touching connector state', async () => {
  const db = new Database(':memory:')
  // The schema before Connector audit existed.
  for (const ddl of CONNECTOR_MIGRATIONS.filter(s => !s.includes('connector_audit'))) db.exec(ddl)
  db.exec(
    `INSERT INTO connector_state (connector, status, reason) VALUES ('linear', 'unavailable', 'revoked')`,
  )

  const { audit, state } = connectorsStore(db)
  await audit.append(call)

  expect(await state.isBlocked('linear')).toBe(true)
  expect(await connectorsStore(db).audit.list()).toEqual([call])
  const columns = db.prepare('PRAGMA table_info(connector_audit)').all() as { name: string }[]
  expect(columns.map(c => c.name)).toEqual([
    'id',
    'channel_id',
    'thread_ts',
    'user_id',
    'connector',
    'tool',
    'outcome',
    'at',
  ])
  db.close()
})
