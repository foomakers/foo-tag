import { describe, it, expect } from 'vitest'
import { openTestDb } from '@learnn/shared/test-utils'
import { SqliteRawEventStore } from '../event-log.js'
import { receiveEvent } from '../receive.js'
import { makeMentionEvent } from '../test-utils/index.js'

/**
 * Contract: the raw event is written to the event log BEFORE the ack, and a
 * re-delivered event (same idempotency key) collapses to a single downstream
 * call — proven against the real schema on an in-memory database.
 */
describe('persist-before-ack contract', () => {
  it('records the event in the log before ack resolves', async () => {
    const db = openTestDb()
    const store = new SqliteRawEventStore(db)
    const order: string[] = []
    const ack = async (): Promise<void> => {
      const n = (db.prepare('SELECT COUNT(*) AS n FROM raw_events').get() as { n: number }).n
      order.push(`ack(persisted=${n})`)
    }
    await receiveEvent(
      { rawEvents: store, botUserId: 'U_BOT', process: async () => {} },
      makeMentionEvent(),
      ack,
    )
    expect(order).toEqual(['ack(persisted=1)'])
    db.close()
  })

  it('collapses a Slack retry to exactly one downstream call', async () => {
    const db = openTestDb()
    const store = new SqliteRawEventStore(db)
    const processed: string[] = []
    const process = async (e: { eventId: string }): Promise<void> => void processed.push(e.eventId)
    const event = makeMentionEvent()
    await receiveEvent({ rawEvents: store, botUserId: 'U_BOT', process }, event, async () => {})
    await receiveEvent({ rawEvents: store, botUserId: 'U_BOT', process }, event, async () => {})
    expect(processed).toEqual(['Ev1'])
    expect((db.prepare('SELECT COUNT(*) AS n FROM raw_events').get() as { n: number }).n).toBe(1)
    db.close()
  })
})
