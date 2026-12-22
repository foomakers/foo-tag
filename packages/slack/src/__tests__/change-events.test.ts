import { describe, it, expect, onTestFinished, vi } from 'vitest'
import { makeTestConfig } from '@learnn/shared/test-utils'
import { createSlackApp, normalizeChange } from '../transport.js'
import { receiveChange } from '../receive.js'
import type { SlackMessageChange, SlackMessageEvent } from '../events.js'
import { openTestDb, SqliteRawEventStore } from '@learnn/storage-sqlite'

type Handler = (args: { event: unknown; body: unknown }) => Promise<void>
// Intercept Bolt registration to exercise the real listeners without a Slack connection.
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
const original = {
  user: 'U1',
  text: 'old',
  ts: '1700000001.000000',
  thread_ts: '1700000000.000100',
}
const reply = { type: 'message', channel: 'C1', ...original }
const EDIT = {
  type: 'message',
  subtype: 'message_changed',
  channel: 'C1',
  ts: '1700000009.000000',
  event_ts: '1700000008.000000',
  message: { ...original, text: 'new', edited: { user: 'U1', ts: '1700000007.000000' } },
  previous_message: original,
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
      editedTs: '1700000007.000000',
      threadTs: '1700000000.000100',
      text: 'new',
      previousText: 'old',
    })
  })

  it.each([
    { event_ts: EDIT.event_ts, editedTs: EDIT.event_ts },
    { event_ts: undefined, editedTs: EDIT.ts },
  ])('uses revision $editedTs without message.edited.ts', ({ event_ts, editedTs }) => {
    const change = { ...EDIT, event_ts, message: { ...original, text: 'new' } }
    expect(normalizeChange(change, body)).toMatchObject({ messageTs: original.ts, editedTs })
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

describe.each([EDIT, DELETE])('receiveChange $subtype', event => {
  const change = normalizeChange(event, body)!

  it('persists before every ack and retries a failed handler until one success', async () => {
    const db = openTestDb()
    const rawEvents = new SqliteRawEventStore(db)
    onTestFinished(() => db.close())
    const order: string[] = []
    const ack = async () => {
      expect(
        db.prepare('SELECT team_id, channel_id, event_id, payload FROM raw_events').all(),
      ).toEqual([{ ...body, channel_id: event.channel, payload: JSON.stringify(event) }])
      order.push('ack')
    }
    let attempts = 0
    const process = async () => {
      order.push('process')
      attempts += 1
      if (attempts === 1) throw new Error('interrupted')
    }
    const deliver = () => receiveChange({ rawEvents, process }, change, ack, event)

    await expect(deliver()).rejects.toThrow('interrupted')
    await deliver()
    await deliver()
    expect(order).toEqual(['ack', 'process', 'ack', 'process', 'ack'])
  })

  it('recovers a raw event left before processing began', async () => {
    const db = openTestDb()
    const rawEvents = new SqliteRawEventStore(db)
    onTestFinished(() => db.close())
    await rawEvents.persist(change, event, true)
    const seen: SlackMessageChange[] = []
    const process = async (input: SlackMessageChange) => {
      seen.push(input)
    }
    await receiveChange({ rawEvents, process }, change, async () => {}, event)
    expect(seen).toEqual([change])
  })

  it('uses an overlapping retry when the first handler fails after both acks', async () => {
    const db = openTestDb()
    const rawEvents = new SqliteRawEventStore(db)
    onTestFinished(() => db.close())
    const started = Promise.withResolvers<void>()
    const firstPost = Promise.withResolvers<void>()
    let attempts = 0
    let acks = 0
    const process = async () => {
      if (++attempts === 1) {
        started.resolve()
        await firstPost.promise
      }
    }
    const ack = async () => {
      acks++
    }
    const deliver = () => receiveChange({ rawEvents, process }, change, ack, event)
    const first = expect(deliver()).rejects.toThrow('Slack unavailable')
    await started.promise
    const duplicate = deliver()
    await Promise.resolve()
    expect({ attempts, acks }).toEqual({ attempts: 1, acks: 2 })
    firstPost.reject(new Error('Slack unavailable'))
    await Promise.all([first, duplicate])
    expect(attempts).toBe(2)
    expect(db.prepare('SELECT change_pending FROM raw_events').get()).toEqual({ change_pending: 0 })
    await deliver()
    expect(attempts).toBe(2)
  })

  it('acks concurrent duplicates while processing only once', async () => {
    const db = openTestDb()
    const rawEvents = new SqliteRawEventStore(db)
    onTestFinished(() => db.close())
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const seen: SlackMessageChange[] = []
    const process = (input: SlackMessageChange) => {
      seen.push(input)
      started.resolve()
      return release.promise
    }
    let acks = 0
    const ack = async () => {
      acks++
    }
    const deliver = () => receiveChange({ rawEvents, process }, change, ack, event)
    const first = deliver()
    await started.promise
    const duplicate = deliver()
    release.resolve()
    await Promise.all([first, duplicate])
    expect(acks).toBe(2)
    expect(seen).toEqual([change])
  })
})

describe('createSlackApp thread and change delivery', () => {
  function setup() {
    const db = openTestDb()
    const rawEvents = new SqliteRawEventStore(db)
    onTestFinished(() => db.close())
    const seen: SlackMessageChange[] = []
    const inputs: SlackMessageEvent[] = []
    const { app } = createSlackApp({
      config: makeTestConfig({
        channels: [{ channelId: reply.channel, repo: 'o/r', allowlist: [], admins: [] }],
      }),
      rawEvents,
      isActiveThread: (event: SlackMessageEvent) =>
        event.channelId === reply.channel && event.threadTs === reply.thread_ts,
      process: async event => {
        inputs.push(event)
      },
      processChange: async c => {
        seen.push(c)
      },
    })
    const handlers = (app as unknown as { eventHandlers: Map<string, Handler> }).eventHandlers
    return {
      db,
      seen,
      inputs,
      handler: handlers.get('message')!,
      mention: handlers.get('app_mention')!,
    }
  }

  it('dispatches a human reply to an active thread once, with its Slack identity', async () => {
    const { handler, inputs } = setup()
    await handler({ event: reply, body })
    await handler({ event: reply, body })
    expect(inputs).toEqual([
      {
        teamId: body.team_id,
        channelId: reply.channel,
        eventId: body.event_id,
        userId: reply.user,
        text: reply.text,
        ts: reply.ts,
        threadTs: reply.thread_ts,
        addressed: false,
      },
    ])
  })

  it.each([
    { thread_ts: undefined },
    { thread_ts: '1700000000.000002' },
    { channel: 'C_OTHER' },
    { user: 'U_BOT' },
    { user: undefined },
    { bot_id: 'B1' },
    { subtype: 'bot_message' },
    { text: '// note' },
    { text: ' ', files: [{ id: 'F1' }] },
    { subtype: 'message_changed' },
    { subtype: 'message_deleted' },
  ])('keeps non-input messages out of the thread (%o)', async patch => {
    const { handler, inputs, seen } = setup()
    await handler({ event: { ...reply, ...patch }, body })
    expect(inputs).toEqual([])
    expect(seen).toEqual([])
  })

  it('dispatches a threaded mention only from app_mention across distinct envelopes', async () => {
    const { handler, mention, inputs } = setup()
    const event = { ...reply, text: '<@U_BOT> issue #1' }
    await handler({ event, body })
    await mention({ event: { ...event, type: 'app_mention' }, body: { ...body, event_id: 'EvA' } })
    expect(inputs.map(e => e.eventId)).toEqual(['EvA'])
  })

  it.each([EDIT, DELETE])('retains the original $subtype payload in SQLite', async event => {
    const { db, handler } = setup()
    await handler({ event, body })
    const row = db
      .prepare(
        'SELECT payload FROM raw_events WHERE team_id = ? AND channel_id = ? AND event_id = ?',
      )
      .get(body.team_id, event.channel, body.event_id) as { payload: string }
    expect(JSON.parse(row.payload)).toEqual(event)
  })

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
