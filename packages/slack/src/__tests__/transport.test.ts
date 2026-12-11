import { describe, it, expect, vi } from 'vitest'
import { openTestDb, makeTestConfig } from '@learnn/shared/test-utils'
import { createSlackApp } from '../transport.js'
import { SqliteRawEventStore } from '../event-log.js'
import { replyThreadTs, type SlackMessageEvent } from '../events.js'
import { FakeSlackPublisher } from '../test-utils/index.js'

/**
 * Transport-level contract (finding r0-1): `createSlackApp` wires BOTH
 * `app.event('app_mention', …)` and `app.message(…)` to one handler. Slack
 * delivers a single human mention as two distinct envelopes (distinct
 * `event_id`), so the event_id-keyed dedup lets both through and the bot replies
 * twice. The exactly-once-per-logical-mention guarantee must hold across the two
 * event types, not only across retries of one envelope.
 *
 * `@slack/bolt` is mocked to capture the handlers `createSlackApp` registers, so
 * each delivery can be dispatched through the real wiring without a Socket Mode
 * connection. The raw event log is the real SQLite store, so the witness is
 * agnostic to which valid fix is chosen (single subscription, or dedup on
 * message identity).
 */

type BoltArgs = { event: unknown; body: unknown }
type BoltHandler = (args: BoltArgs) => Promise<void>

interface FakeBoltApp {
  eventHandlers: Map<string, BoltHandler>
  messageHandlers: BoltHandler[]
}

vi.mock('@slack/bolt', () => {
  class FakeApp {
    eventHandlers = new Map<string, (args: { event: unknown; body: unknown }) => Promise<void>>()
    messageHandlers: Array<(args: { event: unknown; body: unknown }) => Promise<void>> = []
    client: Record<string, unknown> = {
      chat: { postMessage: async (): Promise<unknown> => ({}) },
      reactions: { add: async (): Promise<unknown> => ({}) },
    }
    event(type: string, handler: (args: { event: unknown; body: unknown }) => Promise<void>): void {
      this.eventHandlers.set(type, handler)
    }
    message(handler: (args: { event: unknown; body: unknown }) => Promise<void>): void {
      this.messageHandlers.push(handler)
    }
  }
  return { App: FakeApp, LogLevel: { INFO: 'info' } }
})

function setup(): {
  publisher: FakeSlackPublisher
  db: ReturnType<typeof openTestDb>
  fake: FakeBoltApp
} {
  const publisher = new FakeSlackPublisher()
  const db = openTestDb()
  const store = new SqliteRawEventStore(db)
  const { app } = createSlackApp({
    config: makeTestConfig(),
    rawEvents: store,
    process: async (event: SlackMessageEvent) =>
      publisher.publishInThread({
        channelId: event.channelId,
        threadTs: replyThreadTs(event),
        text: 'reply',
      }),
  })
  const fake = app as unknown as FakeBoltApp
  return { publisher, db, fake }
}

async function dispatchAppMention(fake: FakeBoltApp, event: unknown, body: unknown): Promise<void> {
  const handler = fake.eventHandlers.get('app_mention')
  if (handler !== undefined) await handler({ event, body })
}

async function dispatchMessage(fake: FakeBoltApp, event: unknown, body: unknown): Promise<void> {
  for (const handler of fake.messageHandlers) await handler({ event, body })
}

const MENTION_RAW = {
  channel: 'C_LEARNN_TAG',
  user: 'U_HUMAN',
  text: 'hi <@U_BOT>',
  ts: '1700000000.000100',
}

describe('createSlackApp mention delivery (finding r0-1)', () => {
  it('replies exactly once when one mention arrives as both app_mention and message', async () => {
    const { publisher, db, fake } = setup()
    await dispatchAppMention(fake, MENTION_RAW, { team_id: 'T1', event_id: 'Ev_APP' })
    await dispatchMessage(fake, MENTION_RAW, { team_id: 'T1', event_id: 'Ev_MSG' })
    expect(publisher.replies.length).toBe(1)
    db.close()
  })

  it('replies once for a single app_mention delivery (control)', async () => {
    const { publisher, db, fake } = setup()
    await dispatchAppMention(fake, MENTION_RAW, { team_id: 'T1', event_id: 'Ev_APP' })
    expect(publisher.replies.length).toBe(1)
    db.close()
  })

  it('does not reply to a non-mention message delivery (control, AC-2)', async () => {
    const { publisher, db, fake } = setup()
    await dispatchMessage(
      fake,
      { ...MENTION_RAW, text: 'just chatting' },
      { team_id: 'T1', event_id: 'Ev_MSG' },
    )
    expect(publisher.replies.length).toBe(0)
    db.close()
  })

  it('still collapses a genuine retry of one envelope to a single reply (boundary)', async () => {
    const { publisher, db, fake } = setup()
    await dispatchAppMention(fake, MENTION_RAW, { team_id: 'T1', event_id: 'Ev_APP' })
    await dispatchAppMention(fake, MENTION_RAW, { team_id: 'T1', event_id: 'Ev_APP' })
    expect(publisher.replies.length).toBe(1)
    db.close()
  })
})

describe('normalizeEvent carries subtype across the boundary (AC-1)', () => {
  it('does not reply to a mention whose only bot signal is subtype bot_message (AC-1)', async () => {
    const { publisher, db, fake } = setup()
    await dispatchAppMention(
      fake,
      { ...MENTION_RAW, subtype: 'bot_message' },
      { team_id: 'T1', event_id: 'Ev_APP' },
    )
    expect(publisher.replies.length).toBe(0)
    db.close()
  })

  it('replies to a human mention carrying no subtype (control, AC-3)', async () => {
    const { publisher, db, fake } = setup()
    await dispatchAppMention(fake, MENTION_RAW, { team_id: 'T1', event_id: 'Ev_APP' })
    expect(publisher.replies.length).toBe(1)
    db.close()
  })
})

describe('createSlackApp acknowledgement reaction (AC-1, AC-4)', () => {
  it('reacts once with :eyes: and keeps one reply across a redelivery', async () => {
    const { publisher, db, fake } = setup()
    const reactions: Array<Record<string, unknown>> = []
    const client = (fake as unknown as { client: Record<string, unknown> }).client
    client['reactions'] = {
      add: async (a: Record<string, unknown>) => void reactions.push(a),
    }
    await dispatchAppMention(fake, MENTION_RAW, { team_id: 'T1', event_id: 'Ev_APP' })
    await dispatchAppMention(fake, MENTION_RAW, { team_id: 'T1', event_id: 'Ev_APP' })
    expect(reactions).toEqual([
      { channel: 'C_LEARNN_TAG', timestamp: MENTION_RAW.ts, name: 'eyes' },
    ])
    expect(publisher.replies.length).toBe(1)
    db.close()
  })

  it('a reactions.add failure does not abort the run (edge)', async () => {
    const { publisher, db, fake } = setup()
    const client = (fake as unknown as { client: Record<string, unknown> }).client
    client['reactions'] = {
      add: async () => {
        throw new Error('rate_limited')
      },
    }
    await dispatchAppMention(fake, MENTION_RAW, { team_id: 'T1', event_id: 'Ev_APP' })
    expect(publisher.replies.length).toBe(1)
    db.close()
  })
})

describe('normalizeEvent attachment presence', () => {
  async function processed(raw: Record<string, unknown>): Promise<SlackMessageEvent | undefined> {
    const db = openTestDb()
    let seen: SlackMessageEvent | undefined
    const { app } = createSlackApp({
      config: makeTestConfig(),
      rawEvents: new SqliteRawEventStore(db),
      process: async event => {
        seen = event
      },
    })
    await (app as unknown as FakeBoltApp).eventHandlers.get('app_mention')?.({
      event: { ...MENTION_RAW, ...raw },
      body: { team_id: 'T1', event_id: 'Ev_F' },
    })
    db.close()
    return seen
  }

  it('sets hasAttachments when files is non-empty, once however many files', async () => {
    expect((await processed({ files: [{ id: 'F1' }] }))?.hasAttachments).toBe(true)
    expect((await processed({ files: [{ id: 'F1' }, { id: 'F2' }] }))?.hasAttachments).toBe(true)
  })

  it('omits hasAttachments for missing or empty files', async () => {
    expect(await processed({})).not.toHaveProperty('hasAttachments')
    expect(await processed({ files: [] })).not.toHaveProperty('hasAttachments')
  })
})
