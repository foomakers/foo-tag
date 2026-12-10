import { createLogger, loadConfig, openDb } from '@learnn/shared'
import { SqliteInputStore } from '@learnn/collaboration'
import { RestGitHubBacklogApi } from '@learnn/connectors'
import {
  createSlackApp,
  SqliteRawEventStore,
  type SlackMessageEvent,
  type SlackPublisher,
} from '@learnn/slack'
import { ManagedAgentsSandboxProvider, AnthropicManagedAgentsSdk } from '@learnn/execution'
import { handleMention, RealAnthropicClient } from '@learnn/session'
import { InMemoryJobStore, InMemoryRunCapabilityStore } from './stores.js'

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
  // Long-lived kill-switch stores: stop/resume state persists across thread messages.
  const execution = new InMemoryRunCapabilityStore()
  const jobs = new InMemoryJobStore()
  const commandAllowlist = config.commandAllowlist
  const provider = new ManagedAgentsSandboxProvider({
    sdk: new AnthropicManagedAgentsSdk({ apiKey: config.anthropic.apiKey }),
    resolveMount: async () => ({ commit: 'HEAD', skills: [] }),
  })

  const refs: { publisher?: SlackPublisher } = {}
  const dispatch = async (event: SlackMessageEvent): Promise<void> => {
    if (!refs.publisher) return
    await handleMention(
      {
        config,
        inputs,
        anthropic,
        publisher: refs.publisher,
        backlog,
        logger,
        execution,
        jobs,
        commandAllowlist,
        provider,
      },
      event,
    )
  }

  const slack = createSlackApp({ config, rawEvents, process: dispatch })
  refs.publisher = slack.publisher
  await slack.app.start()
  logger.info({ channel: config.channel.channelId }, 'learnn-tag service started')
}

main().catch((error: unknown) => {
  createLogger().error({ err: error }, 'learnn-tag service failed to start')
  process.exitCode = 1
})
