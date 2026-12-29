import {
  createLogger,
  hostConfig,
  loadConfig,
  type AppConfig,
  type Logger,
  type StoragePorts,
} from '@learnn/shared'
import type { Db } from '@learnn/storage-sqlite'
import { declaredTrackerOf } from '@learnn/connectors'
import { createSlackApp } from '@learnn/slack'
import { createTelegramClient } from '@learnn/telegram'
import { selectStorage } from './storage-select.js'
import { compose, type ClientHooks, type Dispatch } from './compose.js'
import { routeChat, type ChatClients } from './chat.js'
import type { SkillRuntime } from './skills.js'

/** The chat clients the config enables, built over one pipeline; `start` begins receiving. */
function createClients(
  config: AppConfig,
  o: {
    ports: StoragePorts
    logger: Logger
    process: Dispatch
    hooks: ClientHooks
  },
) {
  const { ports, logger, process, hooks } = o
  const { slack: slackConfig, telegram: telegramConfig } = config
  const slack =
    slackConfig &&
    createSlackApp({
      config: { ...config, slack: slackConfig },
      ...ports.slack,
      logger,
      process,
      processDuplicate: message =>
        process({ ...message, repositoryNoticeOnly: true }, async () => {}),
      ...hooks,
    })
  const telegram =
    telegramConfig &&
    createTelegramClient({
      config: telegramConfig,
      ...ports.telegram,
      logger,
      process,
      processChange: hooks.processChange,
      questionActions: hooks.questionActions,
    })
  return {
    clients: { ...(slack && { slack }), ...(telegram && { telegram }) } as ChatClients,
    start: async () => {
      await slack?.app.start()
      telegram?.start()
    },
  }
}

/**
 * Host entry (Socket Mode / long polling): builds the chat clients over the shared composition
 * and runs the Slack → collaboration → session → Slack mention→reply path.
 */
export async function main(
  config: AppConfig = hostConfig(loadConfig(process.env, declaredTrackerOf(process.cwd()))),
  db?: Db,
  runtime?: SkillRuntime | ((channelId: string) => SkillRuntime),
): Promise<void> {
  const logger = createLogger()
  const clients: ChatClients = {}
  const chat = routeChat(clients)
  let created: ReturnType<typeof createClients> | undefined
  await compose(config, logger, chat, {
    storage: () => selectStorage(process.env, config.dbPath, db),
    ...(runtime && { runtime }),
    attach: core => {
      created = createClients(config, { ...core, logger, process: core.dispatch })
      Object.assign(clients, created.clients)
    },
  })
  await created?.start()
  logger.info({ channels: config.channels.map(b => b.channelId) }, 'foo-tag service started')
}

main().catch((error: unknown) => {
  createLogger().error({ err: error }, 'foo-tag service failed to start')
  process.exitCode = 1
})
