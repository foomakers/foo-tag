import { describe, it, expect, vi } from 'vitest'
import { makeTestConfig } from '@learnn/shared/test-utils'
import { createSlackApp } from '../transport.js'
import { SqliteRawEventStore } from '../event-log.js'
import { openTestDb } from '@learnn/storage-sqlite'

type ActionHandler = (args: { ack: () => Promise<void>; body: unknown }) => Promise<void>
const registered: Array<{ pattern: RegExp; handler: ActionHandler }> = []

vi.mock('@slack/bolt', () => {
  class FakeApp {
    client = { chat: {} }
    event(): void {}
    message(): void {}
    action(pattern: RegExp, handler: ActionHandler): void {
      registered.push({ pattern, handler })
    }
  }
  return { App: FakeApp, LogLevel: { INFO: 'info' }, webApi: { WebClient: class {} } }
})

describe('question button wiring', () => {
  it('routes a question click through resolve, ack, respond', async () => {
    const order: string[] = []
    createSlackApp({
      config: makeTestConfig(),
      rawEvents: new SqliteRawEventStore(openTestDb()),
      process: async () => {},
      questionActions: {
        resolve: () => (order.push('resolve'), 'ok'),
        respond: async () => void order.push('respond'),
      },
    })
    const { pattern, handler } = registered[0]!
    expect(pattern.test('question:3:0')).toBe(true)
    await handler({
      ack: async () => void order.push('ack'),
      body: {
        user: { id: 'U1' },
        channel: { id: 'C1' },
        actions: [{ action_id: 'question:3:0', value: 'A', action_ts: '1' }],
      },
    })
    expect(order).toEqual(['resolve', 'ack', 'respond'])
  })

  it('acks and ignores a payload that is not a question click', async () => {
    const acked = vi.fn(async () => {})
    await registered[0]!.handler({ ack: acked, body: {} })
    expect(acked).toHaveBeenCalled()
  })
})
