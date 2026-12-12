import { createLogger, loadConfig, openDb, type Db, type Logger } from '@learnn/shared'
import {
  SqliteInputStore,
  SqlitePendingInputs,
  presentConnectorNotice,
} from '@learnn/collaboration'
import {
  ConnectorError,
  ConnectorStateStore,
  probeAndResume,
  withRetry,
  type ConnectorRead,
  type GitHubBacklogApi,
  RestGitHubBacklogApi,
  WorkQueue,
  type RepoRef,
  type ConnectorNotice,
} from '@learnn/connectors'
import {
  createSlackApp,
  SqliteRawEventStore,
  type SlackMessageChange,
  type SlackMessageEvent,
  replyThreadTs,
  type SlackPublisher,
} from '@learnn/slack'
import {
  answerBacklog,
  handleMention,
  handleMessageChange,
  parseRepo,
  RealAnthropicClient,
  ThreadRuns,
  type MentionPipelineDeps,
} from '@learnn/session'

const RECOVERY_INTERVAL_MS = 60_000

type Refs = { publisher?: SlackPublisher; thread?: { channelId: string; threadTs: string } }

type Connectors = { state: ConnectorStateStore; queue: WorkQueue }
type Op =
  | { op: 'list'; state?: 'open' | 'closed' | 'all'; labels?: string[] }
  | { op: 'get'; n: number }
type Queued = Op & { thread?: Refs['thread'] }

const GITHUB = 'github'

/** Strict view of the raw API: a failed read throws (ConnectorError carries the HTTP status). */
function strict(raw: RestGitHubBacklogApi): GitHubBacklogApi {
  const check = <T>(r: ConnectorRead<T>): T => {
    if (r.ok) return r.value
    const m = /^HTTP (\d+)$/.exec(r.detail ?? '')
    throw m
      ? new ConnectorError(Number(m[1]), r.retryAfter)
      : new Error(r.detail ?? 'connector unavailable')
  }
  return {
    listIssues: async (repo, f) => ({ ok: true, value: check(await raw.listIssues(repo, f)) }),
    getIssue: async (repo, n) => ({ ok: true, value: check(await raw.getIssue(repo, n)) }),
  }
}

/** Real reads go through withRetry; exhaustion marks github unavailable, notifies, and queues the request for replay. */
function resilient(o: {
  strictApi: GitHubBacklogApi
  connectors: Connectors
  refs: Refs
  notify: (n: ConnectorNotice) => void
}): GitHubBacklogApi {
  const { strictApi, connectors, refs, notify } = o
  const guard = async <T>(
    q: Op,
    run: () => Promise<ConnectorRead<T>>,
  ): Promise<ConnectorRead<T>> => {
    const queue = (): void => {
      connectors.queue.enqueue(
        GITHUB,
        JSON.stringify({ ...q, thread: refs.thread } satisfies Queued),
      )
    }
    const down: ConnectorRead<T> = {
      ok: false,
      reason: 'unavailable',
      detail: 'connector unavailable',
    }
    if (connectors.state.isBlocked(GITHUB)) {
      queue()
      return down
    }
    const r = await withRetry(run)
    if (r.ok) return r.value
    const reason = r.reason === 'revoked' ? 'revoked' : 'transient-timeout'
    connectors.state.markUnavailable(GITHUB, reason)
    notify({ connector: GITHUB, event: 'unavailable', reason })
    queue()
    return down
  }
  return {
    listIssues: (repo, f) =>
      guard({ op: 'list', ...(f?.state ? { state: f.state } : {}), labels: f?.labels ?? [] }, () =>
        strictApi.listIssues(repo, f),
      ),
    getIssue: (repo, n) => guard({ op: 'get', n }, () => strictApi.getIssue(repo, n)),
  }
}

/** Recovery: notices go to the most recent active thread; the probe is one cheap backlog read. */
function scheduleRecovery(o: {
  connectors: Connectors
  strictApi: GitHubBacklogApi
  repo: RepoRef
  botName: string
  logger: Logger
  refs: Refs
  notify: (n: ConnectorNotice) => void
}): void {
  const { connectors, strictApi, repo, botName, logger, refs, notify } = o
  const recovery = {
    ...connectors,
    handler: async (payload: string): Promise<void> => {
      const q = JSON.parse(payload) as Queued
      const query =
        q.op === 'get'
          ? { issueNumber: q.n, state: 'open' as const, labels: [], write: false }
          : { state: q.state ?? 'open', labels: q.labels ?? [], write: false }
      const text = await answerBacklog({ backlog: strictApi, repo, botName }, query)
      logger.info({ event: 'connector.replay' }, 'replayed queued connector work')
      const thread = q.thread ?? refs.thread
      if (refs.publisher && thread) await refs.publisher.publishInThread({ ...thread, text })
    },
    notify,
  }
  const probe = async (): Promise<void> => {
    await strictApi.listIssues(repo, { state: 'open' })
  }
  setInterval(() => {
    for (const c of connectors.state.list()) {
      if (c.status === 'unavailable') {
        void probeAndResume(c.connector, probe, recovery).catch(() => undefined)
      }
    }
  }, RECOVERY_INTERVAL_MS).unref()
}

/** Notices go to the most recent active thread; real reads are strict then wrapped with retry/queue/availability. */
function wireConnectors(backlog: RestGitHubBacklogApi, connectors: Connectors, refs: Refs) {
  const notify = (notice: ConnectorNotice): void => {
    if (!refs.publisher || !refs.thread) return
    void refs.publisher
      .publishInThread({ ...refs.thread, text: presentConnectorNotice(notice) })
      .catch(() => undefined)
  }
  const strictApi = strict(backlog)
  return { notify, strictApi, resilientApi: resilient({ strictApi, connectors, refs, notify }) }
}

function openThreadInputs(db: Db) {
  const inputs = new SqliteInputStore(db)
  inputs.recoverLeased()
  return { inputs, runs: new ThreadRuns(new SqlitePendingInputs(db)) }
}

/**
 * Composition root: wiring only, no business logic. Builds the dependencies and
 * runs the Slack → collaboration → session → Slack mention→reply path.
 */
export async function main(): Promise<void> {
  const config = loadConfig()
  const logger = createLogger()
  const db = openDb(config.dbPath)
  const { inputs, runs } = openThreadInputs(db)
  const rawEvents = new SqliteRawEventStore(db)
  const anthropic = new RealAnthropicClient(config.anthropic.apiKey, config.anthropic.model)
  const backlog = new RestGitHubBacklogApi(
    config.github.token ? { token: config.github.token } : {},
  )

  const connectors = { state: new ConnectorStateStore(db), queue: new WorkQueue(db) }
  const refs: Refs = {}
  const { notify, strictApi, resilientApi } = wireConnectors(backlog, connectors, refs)
  const pipelineDeps = (publisher: SlackPublisher): MentionPipelineDeps => ({
    config,
    inputs,
    runs,
    anthropic,
    publisher,
    backlog: resilientApi,
    logger,
    connectors,
  })
  const process = async (event: SlackMessageEvent): Promise<void> => {
    if (!refs.publisher) return
    refs.thread = { channelId: event.channelId, threadTs: replyThreadTs(event) }
    await handleMention(pipelineDeps(refs.publisher), event)
  }
  const processChange = async (change: SlackMessageChange): Promise<void> => {
    if (refs.publisher) await handleMessageChange(pipelineDeps(refs.publisher), change)
  }

  const isActiveThread = ({ teamId, channelId, threadTs }: SlackMessageEvent) =>
    threadTs !== undefined && runs.activeJobId(channelId, threadTs, teamId) !== undefined
  const slack = createSlackApp({ config, rawEvents, process, processChange, isActiveThread })
  refs.publisher = slack.publisher
  scheduleRecovery({
    connectors,
    strictApi,
    repo: parseRepo(config.channel.repo),
    botName: config.slack.botName,
    logger,
    refs,
    notify,
  })
  await slack.app.start()
  logger.info({ channel: config.channel.channelId }, 'learnn-tag service started')
}

main().catch((error: unknown) => {
  createLogger().error({ err: error }, 'learnn-tag service failed to start')
  process.exitCode = 1
})
