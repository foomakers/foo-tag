import { describe, it, expect, vi } from 'vitest'
import { makeTestConfig } from '@learnn/shared/test-utils'
import { createSlackApp, normalizeChange } from '../transport.js'
import { SqliteRawEventStore } from '../event-log.js'
import type { SlackMessageChange } from '../events.js'
import { openTestDb } from '@learnn/storage-sqlite'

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

const body = { team_id: 'T1', event_id: 'Ev20' }
// Slack delivers the deletion of a parent that has replies as a message_changed tombstone.
const TOMBSTONE = {
  type: 'message',
  subtype: 'message_changed',
  channel: 'C1',
  ts: '1700000009.000000',
  message: {
    subtype: 'tombstone',
    user: 'USLACKBOT',
    text: 'This message was deleted.',
    ts: '1700000001.000000',
  },
  previous_message: {
    user: 'U1',
    text: '<@U_BOT> hello',
    ts: '1700000001.000000',
    thread_ts: '1700000001.000000',
  },
}
// Link unfurl / attachment update: message_changed whose text did not change.
const UNFURL = {
  type: 'message',
  subtype: 'message_changed',
  channel: 'C1',
  ts: '1700000009.000000',
  message: {
    user: 'U1',
    text: 'see https://github.com/x/y/pull/1',
    ts: '1700000001.000000',
    attachments: [{ title: 'PR' }],
  },
  previous_message: {
    user: 'U1',
    text: 'see https://github.com/x/y/pull/1',
    ts: '1700000001.000000',
  },
}

function setup() {
  const seen: SlackMessageChange[] = []
  const { app } = createSlackApp({
    config: makeTestConfig(),
    rawEvents: new SqliteRawEventStore(openTestDb()),
    process: async () => {},
    processChange: async c => {
      seen.push(c)
    },
  })
  const handler = (app as unknown as { eventHandlers: Map<string, Handler> }).eventHandlers.get(
    'message',
  )!
  return { seen, handler }
}

describe('tombstone deletion (r0-1)', () => {
  it('normalizes a tombstone message_changed as a deletion of the parent', () => {
    expect(normalizeChange(TOMBSTONE, body)).toEqual({
      kind: 'deleted',
      teamId: 'T1',
      channelId: 'C1',
      eventId: 'Ev20',
      userId: 'U1',
      messageTs: '1700000001.000000',
      threadTs: '1700000001.000000',
      previousText: '<@U_BOT> hello',
    })
  })

  it('delivers the tombstone to processChange as exactly one deleted change', async () => {
    const { seen, handler } = setup()
    await handler({ event: TOMBSTONE, body })
    expect(seen.map(c => [c.kind, c.messageTs])).toEqual([['deleted', '1700000001.000000']])
  })
})

describe('unchanged-text message_changed (r0-2)', () => {
  it('is not an edit: nothing is delivered', async () => {
    const { seen, handler } = setup()
    await handler({ event: UNFURL, body })
    expect(seen).toEqual([])
  })
})
