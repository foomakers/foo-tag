import { createLogger, loadConfig, openDb, type Logger } from '@learnn/shared'
import { SqliteInputStore, presentConnectorNotice } from '@learnn/collaboration'
import {
  ConnectorStateStore,
  probeAndResume,
  RestGitHubBacklogApi,
  WorkQueue,
  type RepoRef,
  type ConnectorNotice,
} from '@learnn/connectors'
import {
  createSlackApp,
  SqliteRawEventStore,
  type SlackMessageEvent,
  replyThreadTs,
  type SlackPublisher,
} from '@learnn/slack'
import { handleMention, parseRepo, RealAnthropicClient } from '@learnn/session'

const RECOVERY_INTERVAL_MS = 60_000

type Refs = { publisher?: SlackPublisher; thread?: { channelId: string; threadTs: string } }

/** Recovery: notices go to the most recent active thread; the probe is one cheap backlog read. */
function scheduleRecovery(o: {
  connectors: { state: ConnectorStateStore; queue: WorkQueue }
  backlog: RestGitHubBacklogApi
  repo: RepoRef
  logger: Logger
  refs: Refs
}): void {
  const { connectors, backlog, repo, logger, refs } = o
  const recovery = {
    ...connectors,
    handler: async (payload: string): Promise<void> => {
      logger.info({ event: 'connector.replay', payload }, 'replaying queued connector work')
    },
    notify: (notice: ConnectorNotice): void => {
      if (!refs.publisher || !refs.thread) return
      void refs.publisher
        .publishInThread({ ...refs.thread, text: presentConnectorNotice(notice) })
        .catch(() => undefined)
    },
  }
  const probe = async (): Promise<void> => {
    const r = await backlog.listIssues(repo, { state: 'open' })
    if (!r.ok) throw new Error('connector probe failed')
  }
  setInterval(() => {
    for (const c of connectors.state.list()) {
      if (c.status === 'unavailable') {
        void probeAndResume(c.connector, probe, recovery).catch(() => undefined)
      }
    }
  }, RECOVERY_INTERVAL_MS).unref()
}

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

  const connectors = { state: new ConnectorStateStore(db), queue: new WorkQueue(db) }

  const refs: Refs = {}
  const dispatch = async (event: SlackMessageEvent): Promise<void> => {
    if (!refs.publisher) return
    refs.thread = { channelId: event.channelId, threadTs: replyThreadTs(event) }
    await handleMention(
      { config, inputs, anthropic, publisher: refs.publisher, backlog, logger, connectors },
      event,
    )
  }

  const slack = createSlackApp({ config, rawEvents, process: dispatch })
  refs.publisher = slack.publisher
  scheduleRecovery({ connectors, backlog, repo: parseRepo(config.channel.repo), logger, refs })
  await slack.app.start()
  logger.info({ channel: config.channel.channelId }, 'learnn-tag service started')
}

main().catch((error: unknown) => {
  createLogger().error({ err: error }, 'learnn-tag service failed to start')
  process.exitCode = 1
})
