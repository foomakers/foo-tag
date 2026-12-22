import { describe, expect, it } from 'vitest'
import { FakeConversationPublisher, FakeQuestionPublisher } from '@learnn/shared/test-utils'
import { routeChat, type Chat } from '../chat.js'

function client() {
  const publisher = Object.assign(new FakeQuestionPublisher(), new FakeConversationPublisher())
  const opened: string[] = []
  const chat: Chat = {
    publisher: publisher as Chat['publisher'],
    progress: {
      open: async target => (opened.push(target.channelId), 'id'),
      update: async () => undefined,
    },
  }
  return { chat, publisher, opened }
}

describe('routeChat', () => {
  it('sends Telegram chat ids to Telegram and Slack ids to Slack', async () => {
    const slack = client()
    const telegram = client()
    const chat = routeChat({ slack: slack.chat, telegram: telegram.chat })
    await chat.progress.open({ channelId: '-1001', threadTs: '1' }, 't')
    await chat.progress.open({ channelId: 'C1', threadTs: '1' }, 't')
    expect(telegram.opened).toEqual(['-1001'])
    expect(slack.opened).toEqual(['C1'])
  })

  it('uses the only configured client, and reads clients at call time', async () => {
    const clients: { slack?: Chat; telegram?: Chat } = {}
    const chat = routeChat(clients)
    await expect(chat.progress.open({ channelId: 'C1', threadTs: '1' }, 't')).rejects.toThrow(
      /no chat client/,
    )
    const telegram = client()
    clients.telegram = telegram.chat
    await chat.progress.open({ channelId: 'C1', threadTs: '1' }, 't')
    expect(telegram.opened).toEqual(['C1'])
  })
})
