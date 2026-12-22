import { describe, expect, it } from 'vitest'
import {
  conversationKey,
  isNote,
  publishRefusal,
  replyThreadTs,
  UnsentRefusal,
  type ConversationPublisher,
} from '../channel.js'

describe('channel ports', () => {
  it('replies in the thread root, or the message itself', () => {
    expect(replyThreadTs({ ts: '2' })).toBe('2')
    expect(replyThreadTs({ ts: '2', threadTs: '1' })).toBe('1')
  })

  it('keys a conversation by workspace, channel, thread', () => {
    expect(conversationKey({ teamId: 'T', channelId: 'C', ts: '2', threadTs: '1' })).toEqual({
      workspace: 'T',
      channel: 'C',
      thread: '1',
    })
  })

  it('treats a // prefix as a note', () => {
    expect(isNote('// aside')).toBe(true)
    expect(isNote('do it')).toBe(false)
  })

  it('turns a confirmed unsent refusal into UnsentRefusal with retryAt', async () => {
    const publisher: ConversationPublisher = {
      addReaction: async () => {},
      publishInThread: async () => {
        throw Object.assign(new Error('x'), { posted: false, retryAt: 5 })
      },
    }
    const error = await publishRefusal(publisher, {
      channelId: 'C',
      threadTs: '1',
      text: 't',
    }).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(UnsentRefusal)
    expect((error as UnsentRefusal).retryAt).toBe(5)
  })

  it('rethrows other failures untouched', async () => {
    const boom = new Error('boom')
    const publisher: ConversationPublisher = {
      addReaction: async () => {},
      publishInThread: async () => {
        throw boom
      },
    }
    await expect(
      publishRefusal(publisher, { channelId: 'C', threadTs: '1', text: 't' }),
    ).rejects.toBe(boom)
  })
})
