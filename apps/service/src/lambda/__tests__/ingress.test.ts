import { createHmac } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import type { RawEventStore } from '@learnn/shared'
import { openSqliteStorage } from '@learnn/storage-sqlite'
import { createStoragePorts } from '@learnn/storage-dynamodb'
import { openTestTable, testEndpoint } from '@learnn/storage-dynamodb/test-utils'
import { createIngress, storedBindings, type IngressRequest } from '../ingress.js'
import type { Queue, QueueEnvelope } from '../queue.js'

const SECRET = 'shh'
const NOW = 1_700_000_000
const BOT = 'UBOT'

function signed(body: string, over: Partial<IngressRequest['headers']> = {}): IngressRequest {
  const sig = `v0=${createHmac('sha256', SECRET).update(`v0:${NOW}:${body}`).digest('hex')}`
  return {
    body,
    headers: {
      'content-type': 'application/json',
      'x-slack-request-timestamp': `${NOW}`,
      'x-slack-signature': sig,
      ...over,
    },
  }
}

const mention = (eventId = 'Ev1', over: Record<string, unknown> = {}) =>
  JSON.stringify({
    type: 'event_callback',
    team_id: 'T1',
    event_id: eventId,
    event: {
      type: 'app_mention',
      channel: 'C1',
      user: 'U1',
      text: `<@${BOT}> hi`,
      ts: '1.1',
      ...over,
    },
  })

/** A raw store that records every call: a rejected request must leave it untouched. */
function recording(): RawEventStore & { calls: string[] } {
  const calls: string[] = []
  const note = (n: string) => async () => void calls.push(n)
  return {
    calls,
    persist: async () => (calls.push('persist'), { isNew: true }),
    isChangePending: async () => (calls.push('pending'), false),
    clearChangePending: note('clear'),
    deferRefusal: note('defer'),
    claimRefusal: async () => (calls.push('claim'), undefined),
  }
}

function fakeQueue(failures = 0) {
  const sent: QueueEnvelope[] = []
  let left = failures
  const queue: Queue = {
    send: async e => {
      if (left-- > 0) throw new Error('sqs down')
      sent.push(e)
    },
  }
  return { sent, queue }
}

const make = (rawEvents: RawEventStore, queue: Queue, bound = ['C1']) =>
  createIngress({
    signingSecret: SECRET,
    botUserId: BOT,
    rawEvents,
    queue,
    isBound: id => bound.includes(id),
    nowSeconds: () => NOW,
    logger: { info() {}, warn() {}, error() {}, debug() {} } as never,
  })

describe('ingress bindings (#176)', () => {
  const declared = [{ channelId: 'C1', repo: 'o/r', allowlist: [], admins: [] }]

  it('writes the declared channels nobody seeded yet, then only reads', async () => {
    const { config } = openSqliteStorage().ports
    const linked = { channelId: 'C2', name: 'new', allowlist: [], admins: [] }
    await config.addBinding(linked)
    expect(await storedBindings(config, declared).listBindings()).toStrictEqual([
      ...declared,
      linked,
    ])
    const readOnly = { ...config, addBinding: () => Promise.reject(new Error('a write')) }
    expect(await storedBindings(readOnly, declared).listBindings()).toHaveLength(2)
  })
})

describe('ingress authentication', () => {
  it('rejects a bad signature with 401 and touches nothing', async () => {
    const raw = recording()
    const { sent, queue } = fakeQueue()
    const res = await make(raw, queue)(signed(mention(), { 'x-slack-signature': 'v0=00' }))
    expect(res.statusCode).toBe(401)
    expect(raw.calls).toEqual([])
    expect(sent).toEqual([])
  })

  it('rejects a missing signature and a stale timestamp', async () => {
    const raw = recording()
    const { sent, queue } = fakeQueue()
    const ingress = make(raw, queue)
    const noSig = signed(mention())
    delete noSig.headers['x-slack-signature']
    expect((await ingress(noSig)).statusCode).toBe(401)
    const stale = signed(mention(), { 'x-slack-request-timestamp': `${NOW - 400}` })
    expect((await ingress(stale)).statusCode).toBe(401)
    expect(raw.calls).toEqual([])
    expect(sent).toEqual([])
  })

  it('echoes the url_verification challenge, writing nothing', async () => {
    const raw = recording()
    const { queue } = fakeQueue()
    const res = await make(
      raw,
      queue,
    )(signed(JSON.stringify({ type: 'url_verification', challenge: 'abc' })))
    expect(res.statusCode).toBe(200)
    expect(JSON.parse(res.body)).toEqual({ challenge: 'abc' })
    expect(raw.calls).toEqual([])
  })

  it('decodes a base64 body', async () => {
    const raw = recording()
    const { queue } = fakeQueue()
    const body = JSON.stringify({ type: 'url_verification', challenge: 'b64' })
    const req = signed(body)
    const res = await make(
      raw,
      queue,
    )({
      ...req,
      body: Buffer.from(body).toString('base64'),
      isBase64Encoded: true,
    })
    expect(JSON.parse(res.body)).toEqual({ challenge: 'b64' })
  })
})

describe.skipIf(!testEndpoint())('ingress on DynamoDB Local', () => {
  async function withStore(run: (raw: RawEventStore) => Promise<void>) {
    const t = await openTestTable()
    try {
      await run(createStoragePorts(t.table).slack.rawEvents)
    } finally {
      await t.drop()
    }
  }

  it('persists a signed mention once, queues it, answers 200 (AC1)', async () => {
    await withStore(async raw => {
      const { sent, queue } = fakeQueue()
      const res = await make(raw, queue)(signed(mention()))
      expect(res.statusCode).toBe(200)
      expect(sent).toHaveLength(1)
      expect(sent[0]).toMatchObject({
        groupId: 'T1:C1:1.1',
        deduplicationId: 'Ev1',
        message: {
          kind: 'message',
          source: 'app_mention',
          message: { text: 'hi', addressed: true },
        },
      })
      expect(await raw.isChangePending({ teamId: 'T1', channelId: 'C1', eventId: 'Ev1' })).toBe(
        false,
      )
    })
  })

  it('a Slack retry of the same event queues nothing more (AC3)', async () => {
    await withStore(async raw => {
      const { sent, queue } = fakeQueue()
      const ingress = make(raw, queue)
      await ingress(signed(mention()))
      expect((await ingress(signed(mention()))).statusCode).toBe(200)
      expect(sent).toHaveLength(1)
    })
  })

  it('a failed queue send answers 500 and the retry completes it', async () => {
    await withStore(async raw => {
      const { sent, queue } = fakeQueue(1)
      const ingress = make(raw, queue)
      expect((await ingress(signed(mention()))).statusCode).toBe(500)
      expect(sent).toHaveLength(0)
      expect((await ingress(signed(mention()))).statusCode).toBe(200)
      expect(sent).toHaveLength(1)
      expect((await ingress(signed(mention()))).statusCode).toBe(200)
      expect(sent).toHaveLength(1)
    })
  })

  it('acknowledges bot, self and unbound-channel mentions without queueing', async () => {
    await withStore(async raw => {
      const { sent, queue } = fakeQueue()
      const ingress = make(raw, queue)
      const cases = [
        mention('E-bot', { bot_id: 'B1' }),
        mention('E-self', { user: BOT }),
        mention('E-unbound', { channel: 'C9' }),
      ]
      for (const body of cases) expect((await ingress(signed(body))).statusCode).toBe(200)
      expect(sent).toEqual([])
    })
  })

  it('queues a plain thread reply in a bound channel, not one outside a thread', async () => {
    await withStore(async raw => {
      const { sent, queue } = fakeQueue()
      const ingress = make(raw, queue)
      const reply = (eventId: string, over: Record<string, unknown>) =>
        JSON.stringify({
          type: 'event_callback',
          team_id: 'T1',
          event_id: eventId,
          event: { type: 'message', channel: 'C1', user: 'U1', text: 'more', ts: '2.2', ...over },
        })
      await ingress(signed(reply('E1', { thread_ts: '1.1' })))
      await ingress(signed(reply('E2', {})))
      await ingress(signed(reply('E3', { thread_ts: '1.1', text: `<@${BOT}> hi` })))
      expect(sent.map(e => e.deduplicationId)).toEqual(['E1'])
      expect(sent[0]?.message).toMatchObject({ kind: 'message', source: 'thread_reply' })
    })
  })

  it('queues an edit as a change', async () => {
    await withStore(async raw => {
      const { sent, queue } = fakeQueue()
      const body = JSON.stringify({
        type: 'event_callback',
        team_id: 'T1',
        event_id: 'E-edit',
        event: {
          type: 'message',
          subtype: 'message_changed',
          channel: 'C1',
          ts: '3.3',
          message: { ts: '1.1', user: 'U1', text: 'new', thread_ts: '1.1' },
          previous_message: { text: 'old' },
        },
      })
      expect((await make(raw, queue)(signed(body))).statusCode).toBe(200)
      expect(sent[0]?.message).toMatchObject({
        kind: 'change',
        change: { kind: 'edited', text: 'new' },
      })
    })
  })

  it('queues a question button click as an answer', async () => {
    await withStore(async raw => {
      const { sent, queue } = fakeQueue()
      const payload = JSON.stringify({
        type: 'block_actions',
        team: { id: 'T1' },
        user: { id: 'U1' },
        channel: { id: 'C1' },
        container: { message_ts: '9.9' },
        actions: [{ action_id: 'question:1:0', value: 'yes', action_ts: '10.1' }],
      })
      const body = new URLSearchParams({ payload }).toString()
      const res = await make(
        raw,
        queue,
      )(signed(body, { 'content-type': 'application/x-www-form-urlencoded' }))
      expect(res.statusCode).toBe(200)
      expect(sent[0]).toMatchObject({
        deduplicationId: 'answer:U1:10.1',
        message: { kind: 'answer', answer: { questionId: 1, option: 'yes' } },
      })
    })
  })
})
