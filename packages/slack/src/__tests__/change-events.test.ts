import { describe, it, expect, vi } from 'vitest'
import { openTestDb, makeTestConfig } from '@learnn/shared/test-utils'
import { createSlackApp, normalizeChange } from '../transport.js'
import { SqliteRawEventStore } from '../event-log.js'
import type { SlackMessageChange } from '../events.js'

type Handler = (args: { event: unknown; body: unknown }) => Promise<void>
vi.mock('@slack/bolt', () => {
  class FakeApp {
    eventHandlers = new Map<string, Handler>()
    client = { chat: { postMessage: async (): Promise<unknown> => ({}) } }
    event(type: string, handler: Handler): void {
      this.eventHandlers.set(type, handler)
    }
  }
  return { App: FakeApp, LogLevel: { INFO: 'info' } }
})

const body = { team_id: 'T1', event_id: 'Ev9' }
const EDIT = {
  type: 'message',
  subtype: 'message_changed',
  channel: 'C1',
  ts: '1700000009.000000',
  message: { user: 'U1', text: 'new', ts: '1700000001.000000', thread_ts: '1700000000.000100' },
  previous_message: { text: 'old', ts: '1700000001.000000' },
}
const DELETE = {
  type: 'message',
  subtype: 'message_deleted',
  channel: 'C1',
  deleted_ts: '1700000001.000000',
  previous_message: { user: 'U1', text: 'old', ts: '1700000001.000000' },
}

describe('normalizeChange contract', () => {
  it('maps message_changed with the new and prior text', () => {
    expect(normalizeChange(EDIT, body)).toEqual({
      kind: 'edited',
      teamId: 'T1',
      channelId: 'C1',
      eventId: 'Ev9',
      userId: 'U1',
      messageTs: '1700000001.000000',
      threadTs: '1700000000.000100',
      text: 'new',
      previousText: 'old',
    })
  })

  it('maps message_deleted using deleted_ts', () => {
    expect(normalizeChange(DELETE, body)).toEqual({
      kind: 'deleted',
      teamId: 'T1',
      channelId: 'C1',
      eventId: 'Ev9',
      userId: 'U1',
      messageTs: '1700000001.000000',
      previousText: 'old',
    })
  })

  it('ignores plain messages and bot edits/deletes', () => {
    expect(normalizeChange({ channel: 'C1', text: 'hi', ts: '1' }, body)).toBeNull()
    expect(
      normalizeChange({ ...EDIT, message: { ...EDIT.message, bot_id: 'B1' } }, body),
    ).toBeNull()
    expect(
      normalizeChange({ ...DELETE, previous_message: { ts: '1', bot_id: 'B1' } }, body),
    ).toBeNull()
  })
})

describe('createSlackApp edit/delete delivery (AC-5)', () => {
  function setup() {
    const db = openTestDb()
    const seen: SlackMessageChange[] = []
    const { app } = createSlackApp({
      config: makeTestConfig(),
      rawEvents: new SqliteRawEventStore(db),
      process: async () => {},
      processChange: async c => {
        seen.push(c)
      },
    })
    const handler = (app as unknown as { eventHandlers: Map<string, Handler> }).eventHandlers.get(
      'message',
    )!
    return { db, seen, handler }
  }

  it('persists the raw event and collapses a Slack retry to one effect', async () => {
    const { db, seen, handler } = setup()
    await handler({ event: EDIT, body })
    await handler({ event: EDIT, body })
    expect(seen).toHaveLength(1)
    const n = db.prepare('SELECT COUNT(*) AS n FROM raw_events').get() as { n: number }
    expect(n.n).toBe(1)
  })

  it('handles a delete and ignores non-change messages', async () => {
    const { seen, handler } = setup()
    await handler({ event: DELETE, body })
    await handler({
      event: { channel: 'C1', text: 'hi', ts: '2' },
      body: { ...body, event_id: 'Ev10' },
    })
    expect(seen.map(c => c.kind)).toEqual(['deleted'])
  })

  it('does not subscribe without a handler', () => {
    const { app } = createSlackApp({
      config: makeTestConfig(),
      rawEvents: new SqliteRawEventStore(openTestDb()),
      process: async () => {},
    })
    expect(
      (app as unknown as { eventHandlers: Map<string, Handler> }).eventHandlers.has('message'),
    ).toBe(false)
  })
})
