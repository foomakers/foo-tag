import type { Logger, StoragePorts } from '@learnn/shared'
import { BoltSlackPublisher, receiveEvent } from '@learnn/slack'
import { recordingProgress } from '@learnn/slack/test-utils'
import { createTelegramClient, createUpdateHandler } from '@learnn/telegram'
import { FakeTelegram } from '@learnn/telegram/test-utils'
import type { ChatClients } from '../chat.js'
import type { Dispatch } from '../compose.js'

/** One chat client over its fake: `send` delivers a mention in a thread, `texts` lists the posts. */
export interface Client {
  chat: ChatClients
  send: (dispatch: Dispatch, thread: number, text: string) => Promise<void>
  texts: () => string[]
}

export function slackClient(ports: StoragePorts): Client {
  const posts: string[] = []
  const postMessage = async ({ text }: { text: string }) => ({ ts: String(posts.push(text)) })
  const client = { chat: { postMessage }, reactions: { add: async () => {} } }
  const publisher = new BoltSlackPublisher({ client } as never)
  let n = 100
  return {
    chat: { slack: { publisher, progress: recordingProgress().progress } },
    send: (dispatch, thread, text) =>
      receiveEvent(
        {
          rawEvents: ports.slack.rawEvents,
          botUserId: 'U_BOT',
          process: message => dispatch(message, async () => {}),
        },
        {
          teamId: 'T1',
          channelId: 'C_FOO_TAG',
          eventId: `Ev${++n}`,
          userId: 'U1HUMAN',
          text: `<@U_BOT> ${text}`,
          ts: `1700000000.000${n}`,
          threadTs: `1700000000.00000${thread}`,
        },
        async () => {},
      ),
    texts: () => posts,
  }
}

export function telegramClient(ports: StoragePorts, logger: Logger): Client {
  const fake = new FakeTelegram()
  const config = { botToken: '1:t', botUserId: '99', botName: 'bot' }
  const process = async () => {}
  const deps = { config, ...ports.telegram, logger, process, fetch: fake.fetch }
  const chat = { id: -100123 }
  let n = 100
  return {
    chat: { telegram: createTelegramClient(deps) },
    send: (dispatch, thread, text) =>
      createUpdateHandler({
        bot: config,
        threads: ports.telegram.threads,
        process: dispatch,
        acknowledge: async () => {},
      })({
        update_id: ++n,
        message: {
          message_id: n,
          chat,
          from: { id: 7 },
          text: `@bot ${text}`,
          entities: [{ type: 'mention', offset: 0, length: 4 }],
          reply_to_message: { message_id: thread, chat },
        },
      }),
    texts: () => fake.callsOf('sendMessage').map(c => String(c.params['text'])),
  }
}
