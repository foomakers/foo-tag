import { describe, it, expect } from 'vitest'
import type { App } from '@slack/bolt'
import { BoltProgressSink } from './progress-sink.js'

interface Calls {
  posts: Array<Record<string, unknown>>
  updates: Array<Record<string, unknown>>
}

function fakeApp(opts: { updateError?: Error; postTs?: string | undefined } = {}): {
  app: App
  calls: Calls
} {
  const calls: Calls = { posts: [], updates: [] }
  const client = {
    chat: {
      postMessage: async (a: Record<string, unknown>) => {
        calls.posts.push(a)
        return { ts: 'postTs' in opts ? opts.postTs : '1700000001.000200' }
      },
      update: async (a: Record<string, unknown>) => {
        calls.updates.push(a)
        if (opts.updateError) throw opts.updateError
        return {}
      },
    },
  }
  return { app: { client } as unknown as App, calls }
}

const target = { channelId: 'C1', threadTs: '1700000000.000100' }

describe('BoltProgressSink (contract with chat.postMessage / chat.update)', () => {
  it('open posts one in-thread message and returns its ts', async () => {
    const { app, calls } = fakeApp()
    const ts = await new BoltProgressSink(app).open(target, 'working')
    expect(ts).toBe('1700000001.000200')
    expect(calls.posts).toHaveLength(1)
    expect(calls.posts[0]).toMatchObject({
      channel: 'C1',
      thread_ts: target.threadTs,
      text: 'working',
    })
  })

  it('update edits the same message in place, posting nothing new', async () => {
    const { app, calls } = fakeApp()
    await new BoltProgressSink(app).update(target, '1700000001.000200', 'more')
    expect(calls.posts).toHaveLength(0)
    expect(calls.updates[0]).toMatchObject({ channel: 'C1', ts: '1700000001.000200', text: 'more' })
  })

  it('tolerates an update to a deleted message (logged, no throw)', async () => {
    const warnings: string[] = []
    const { app } = fakeApp({ updateError: new Error('message_not_found') })
    const sink = new BoltProgressSink(app, { warn: (_o, m) => void warnings.push(m) })
    await expect(sink.update(target, 'gone', 'x')).resolves.toBeUndefined()
    expect(warnings).toHaveLength(1)
  })

  it('open fails loudly when Slack returns no ts', async () => {
    const { app } = fakeApp({ postTs: undefined })
    await expect(new BoltProgressSink(app).open(target, 'x')).rejects.toThrow(/no ts/)
  })
})
