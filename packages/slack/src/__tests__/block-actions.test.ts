import { describe, it, expect } from 'vitest'
import { normalizeBlockAction, receiveBlockAction } from '../interactions.js'

const body = {
  team: { id: 'T1' },
  user: { id: 'U1' },
  channel: { id: 'C1' },
  container: { message_ts: '5.5' },
  actions: [{ action_id: 'question:7:1', value: 'web', action_ts: '99.1' }],
}

describe('normalizeBlockAction', () => {
  it('maps the Slack payload to a normalized action with an idempotency key', () => {
    expect(normalizeBlockAction(body)).toEqual({
      teamId: 'T1',
      channelId: 'C1',
      userId: 'U1',
      questionId: 7,
      option: 'web',
      actionKey: 'U1:99.1',
      messageTs: '5.5',
    })
  })

  it('ignores payloads that are not a question button', () => {
    expect(
      normalizeBlockAction({ ...body, actions: [{ action_id: 'x', value: 'a', action_ts: '1' }] }),
    ).toBeNull()
    expect(normalizeBlockAction({})).toBeNull()
  })
})

describe('receiveBlockAction', () => {
  it('persists (resolves) before acking, then responds', async () => {
    const order: string[] = []
    const action = normalizeBlockAction(body)!
    await receiveBlockAction(
      {
        resolve: () => {
          order.push('resolve')
          return 'closed'
        },
        respond: async (_a, outcome) => {
          order.push(`respond:${outcome}`)
        },
      },
      action,
      async () => {
        order.push('ack')
      },
    )
    expect(order).toEqual(['resolve', 'ack', 'respond:closed'])
  })
})
