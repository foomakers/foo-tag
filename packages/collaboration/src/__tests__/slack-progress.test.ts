import { describe, it, expect } from 'vitest'
import type { App } from '@slack/bolt'
import { BoltProgressSink } from '@learnn/slack'
import { CoalescedProgress } from '../progress.js'

function fakeApp(): { app: App; posts: unknown[]; updates: Array<Record<string, unknown>> } {
  const posts: unknown[] = []
  const updates: Array<Record<string, unknown>> = []
  const client = {
    chat: {
      postMessage: async (a: unknown) => {
        posts.push(a)
        return { ts: 'M1' }
      },
      update: async (a: Record<string, unknown>) => void updates.push(a),
    },
  }
  return { app: { client } as unknown as App, posts, updates }
}

const target = { channelId: 'C1', threadTs: 'T1' }

describe('CoalescedProgress over the Slack ProgressSink (AC-2, AC-3)', () => {
  it('posts exactly one message and edits it in place for every later chunk', async () => {
    const { app, posts, updates } = fakeApp()
    const progress = new CoalescedProgress(new BoltProgressSink(app), target)
    await progress.append('a')
    await progress.append('b')
    await progress.append('c')
    expect(posts).toHaveLength(1)
    expect(updates.map(u => [u['ts'], u['text']])).toEqual([
      ['M1', 'ab'],
      ['M1', 'abc'],
    ])
  })

  it('renders the terminal notice into the same message, not a new one', async () => {
    const { app, posts, updates } = fakeApp()
    const progress = new CoalescedProgress(new BoltProgressSink(app), target)
    await progress.append('work')
    await progress.note('error: boom')
    expect(posts).toHaveLength(1)
    expect(updates[0]).toMatchObject({ ts: 'M1', text: 'work\n\nerror: boom' })
  })

  it('a deleted progress message does not crash later updates (edge)', async () => {
    const { app } = fakeApp()
    ;(app.client.chat as unknown as { update: () => Promise<never> }).update = async () => {
      throw new Error('message_not_found')
    }
    const progress = new CoalescedProgress(new BoltProgressSink(app), target)
    await progress.append('a')
    await expect(progress.append('b')).resolves.toBeUndefined()
  })
})
