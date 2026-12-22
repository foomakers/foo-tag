import type { AckFn, AnswerHandler, ChannelChange, ChannelMessage, Logger } from '@learnn/shared'
import type { Db } from '@learnn/storage-sqlite'
import { TelegramApi, type FetchLike } from './api.js'
import { TelegramEventLog } from './event-log.js'
import { createCallbackHandler } from './interactions.js'
import { TelegramQuestionPublisher, type CallbackAlerts } from './publish/questions.js'
import { TelegramProgressSink } from './publish/progress.js'
import { TelegramResultPublisher } from './publish/results.js'
import { createUpdateHandler } from './receive.js'
import { ThreadStore } from './threads.js'
import { createPoller } from './transport.js'

export interface TelegramClientDeps {
  config: { botToken: string; botUserId: string; botName: string }
  db: Db
  logger: Logger
  /** The core's entry for an addressed message. */
  process: (message: ChannelMessage, acknowledge: AckFn) => Promise<void>
  processChange?: (change: ChannelChange) => Promise<void>
  questionActions?: AnswerHandler<unknown>
  fetch?: FetchLike
}

/** The Telegram adapter, composed: publishers for the core's ports and the polling loop that feeds it. */
export function createTelegramClient(deps: TelegramClientDeps) {
  const { config, db, logger } = deps
  const api = new TelegramApi({
    token: config.botToken,
    ...(deps.fetch && { fetch: deps.fetch }),
    log: line => logger.debug(line),
  })
  const threads = new ThreadStore(db)
  const alerts: CallbackAlerts = new Map()
  const publisher = new TelegramQuestionPublisher(api, threads, { db, alerts })
  const { questionActions, processChange } = deps
  const handle = createUpdateHandler({
    bot: config,
    threads,
    process: deps.process,
    acknowledge: message => publisher.addReaction(message.channelId, message.ts, 'eyes'),
    ...(processChange && { processChange }),
    ...(questionActions && {
      processCallback: createCallbackHandler({ api, db, alerts, answers: questionActions }),
    }),
  })
  const poller = createPoller({ api, log: new TelegramEventLog(db), handle, logger })
  return {
    publisher,
    progress: new TelegramProgressSink(api, threads),
    results: new TelegramResultPublisher(api, publisher),
    /** Starts polling in the background; the loop only ends on `stop()`. */
    start(): void {
      void poller.start().catch((err: unknown) => logger.error({ err }, 'telegram polling stopped'))
    },
    stop: () => poller.stop(),
  }
}

export type TelegramClient = ReturnType<typeof createTelegramClient>
