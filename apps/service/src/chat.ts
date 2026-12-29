import type { ProgressSink } from '@learnn/collaboration'
import type {
  AppConfig,
  ConversationPublisher,
  Logger,
  QuestionPublisher,
  StoragePorts,
} from '@learnn/shared'
import { createTelegramClient } from '@learnn/telegram'

/** One chat client's outgoing side, as the core sees it. */
export interface Chat {
  publisher: ConversationPublisher & QuestionPublisher
  progress: ProgressSink
}

export interface ChatClients {
  slack?: Chat
  telegram?: Chat
}

/** Outgoing only. The host owns Telegram polling. */
export function telegramChat({ telegram }: AppConfig, ports: StoragePorts, logger: Logger) {
  return (
    telegram &&
    createTelegramClient({ config: telegram, ...ports.telegram, logger, process: async () => {} })
  )
}

/** Telegram chat ids are (negative) integers; Slack ids are letters-and-digits, so they never collide. */
const isTelegramChat = (channelId: string) => /^-?\d+$/.test(channelId)

/**
 * One outgoing surface over the running clients: each call goes to the client that owns the
 * channel. Clients are read at call time, so the router can be handed out before they exist.
 */
export function routeChat(clients: ChatClients): Chat {
  const of = (channelId: string): Chat => {
    const chat = isTelegramChat(channelId)
      ? (clients.telegram ?? clients.slack)
      : (clients.slack ?? clients.telegram)
    if (!chat) throw new Error(`no chat client serves channel ${channelId}`)
    return chat
  }
  return {
    publisher: {
      addReaction: async (channelId, ts, name) =>
        of(channelId).publisher.addReaction(channelId, ts, name),
      publishInThread: async (reply, kind) =>
        of(reply.channelId).publisher.publishInThread(reply, kind),
      postQuestion: async post => of(post.channelId).publisher.postQuestion(post),
      resolveQuestion: async (channelId, ...rest) =>
        of(channelId).publisher.resolveQuestion(channelId, ...rest),
      postEphemeral: async (channelId, ...rest) =>
        of(channelId).publisher.postEphemeral(channelId, ...rest),
    },
    progress: {
      open: async (target, text) => of(target.channelId).progress.open(target, text),
      update: async (target, messageTs, text) =>
        of(target.channelId).progress.update(target, messageTs, text),
    },
  }
}
