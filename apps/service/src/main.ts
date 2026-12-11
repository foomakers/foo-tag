import { createLogger, loadConfig, openDb } from '@learnn/shared'
import { SqliteInputStore } from '@learnn/collaboration'
import { publishCompletedRun } from './sandbox-result.js'
import { configuredProvider } from './sandbox.js'
import { RestGitHubBacklogApi } from '@learnn/connectors'
import { createSlackApp, SqliteRawEventStore, type SlackMessageEvent } from '@learnn/slack'
import { handleMention, RealAnthropicClient } from '@learnn/session'

/**
 * Composition root: wiring only, no business logic. Builds the dependencies and
 * runs the Slack → collaboration → session → Slack mention→reply path.
 */
export async function main(): Promise<void> {
  const config = loadConfig()
  const logger = createLogger()
  const db = openDb(config.dbPath)
  const inputs = new SqliteInputStore(db)
  const rawEvents = new SqliteRawEventStore(db)
  const anthropic = new RealAnthropicClient(config.anthropic.apiKey, config.anthropic.model)
  const backlog = new RestGitHubBacklogApi(
    config.github.token ? { token: config.github.token } : {},
  )

  const publishCompleted = publishCompletedRun(db)
  const provider = configuredProvider(config)
  const dispatch = async (
    event: SlackMessageEvent,
    onRegistered: () => Promise<void>,
  ): Promise<void> => {
    await handleMention(
      {
        config,
        inputs,
        anthropic,
        publisher: slack.publisher,
        backlog,
        logger,
        sandbox: { provider, progress: slack.progress, logger, publishCompleted },
      },
      event,
      onRegistered,
    )
  }

  const slack = createSlackApp({ config, rawEvents, handleMention: dispatch })
  await slack.app.start()
  logger.info({ channel: config.channel.channelId }, 'learnn-tag service started')
}

main().catch((error: unknown) => {
  createLogger().error({ err: error }, 'learnn-tag service failed to start')
  process.exitCode = 1
})
