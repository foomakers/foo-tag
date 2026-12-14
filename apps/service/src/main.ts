import {
  createLogger,
  loadConfig,
  openDb,
  type AppConfig,
  type Db,
  type Logger,
} from '@learnn/shared'
import {
  runAllowlistMigration,
  SqliteAllowlistStore,
  SqliteInputStore,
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
  type SlackMessageEvent,
  type SlackTransportDeps,
  replyThreadTs,
  type SlackPublisher,
} from '@learnn/slack'
import { ManagedAgentsSandboxProvider, type SandboxProvider } from '@learnn/execution'
import {
  createBudget,
  handleMention,
  managedBudgetBlock,
  parseRepo,
  readBacklogAnswer,
  RealAnthropicClient,
  threadBudgetStatus,
  PilotActivity,
  SessionTimings,
  SandboxQueue,
  type BacklogQuery,
} from '@learnn/session'

import { skillPublication } from './skill-result.js'
import { configuredProvider, prepareSandbox } from './sandbox.js'
import { publishCompletedRun } from './sandbox-result.js'

const RECOVERY_INTERVAL_MS = 60_000

type Refs = { publisher?: SlackPublisher; thread?: { channelId: string; threadTs: string } }

type Connectors = { state: ConnectorStateStore; queue: WorkQueue }
type Op =
  | { op: 'list'; state?: 'open' | 'closed' | 'all'; labels?: string[] }
  | { op: 'get'; n: number }
type Source = { thread: NonNullable<Refs['thread']>; eventId: string; write: boolean }
type Queued = Op & Partial<Source>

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
  source: Source
  notify: (n: ConnectorNotice) => void
}): GitHubBacklogApi {
  const { strictApi, connectors, source, notify } = o
  const guard = async <T>(
    q: Op,
    run: () => Promise<ConnectorRead<T>>,
  ): Promise<ConnectorRead<T>> => {
    const queue = (): void => {
      connectors.queue.enqueue(GITHUB, JSON.stringify({ ...q, ...source } satisfies Queued))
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
  activity: PilotActivity
  logger: Logger
  refs: Refs
  notify: (n: ConnectorNotice) => void
}): void {
  const { connectors, strictApi, repo, botName, logger, refs, notify } = o
  const recovery = {
    ...connectors,
    handler: async (payload: string): Promise<void> => {
      const q = JSON.parse(payload) as Queued
      const write = q.write === true
      const query =
        q.op === 'get'
          ? { issueNumber: q.n, state: 'open' as const, labels: [], write }
          : { state: q.state ?? 'open', labels: q.labels ?? [], write }
      const { text, answered } = await readBacklogAnswer(
        { backlog: strictApi, repo, botName },
        query,
      )
      logger.info({ event: 'connector.replay' }, 'replayed queued connector work')
      const thread = q.thread ?? refs.thread
      if (!refs.publisher || !thread) return
      await refs.publisher.publishInThread({ ...thread, text })
      if (answered && q.eventId && q.write === false) o.activity.answered(q.eventId)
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

function notifier(refs: Refs) {
  return (notice: ConnectorNotice): void => {
    if (!refs.publisher || !refs.thread) return
    void refs.publisher
      .publishInThread({ ...refs.thread, text: presentConnectorNotice(notice) })
      .catch(() => undefined)
  }
}

function wireConnectors(config: AppConfig, db: Db, logger: Logger, activity: PilotActivity) {
  const strictApi = strict(
    new RestGitHubBacklogApi(config.github.token ? { token: config.github.token } : {}),
  )
  const connectors = { state: new ConnectorStateStore(db), queue: new WorkQueue(db) }
  const refs: Refs = {}
  function backlogFor(eventId: string, thread: Source['thread'], publisher: SlackPublisher) {
    const notify = notifier({ thread, publisher })
    return ({ write }: BacklogQuery) => {
      refs.thread = thread
      return resilient({ strictApi, connectors, notify, source: { eventId, thread, write } })
    }
  }
  function startRecovery(publisher: SlackPublisher) {
    refs.publisher = publisher
    scheduleRecovery({
      connectors,
      strictApi,
      repo: parseRepo(config.channel.repo),
      botName: config.slack.botName,
      logger,
      refs,
      activity,
      notify: notifier(refs),
    })
  }
  return { connectors, backlogFor, startRecovery }
}

function wirePilotState(config: AppConfig, db: Db, logger: Logger) {
  runAllowlistMigration(db)
  const allowlist = new SqliteAllowlistStore(db)
  allowlist.seedFromConfig(config.channel)
  return {
    allowlist,
    activity: new PilotActivity(db, logger),
    timings: new SessionTimings(db, Date.now, logger),
  }
}

function wireSandbox(config: AppConfig, db: Db) {
  return {
    sandbox: {
      queue: new SandboxQueue(),
      provider: configuredProvider(config),
      prepare: prepareSandbox(config),
      publishCompleted: publishCompletedRun(db),
    },
    publish: skillPublication(db, config.channel.repo),
  }
}

function coordinatorFor(db: Db, { apiKey, model }: AppConfig['anthropic']) {
  const budget = createBudget({ db })
  return (event: SlackMessageEvent, threadTs: string) => {
    const jobId = `${event.teamId}/${event.channelId}/${threadTs}`
    const runId = `${jobId}/${event.eventId}`
    return {
      anthropic: new RealAnthropicClient(apiKey, model, budget, { runId, jobId }),
      budget: () => threadBudgetStatus(db, jobId, model),
      checkBudget: (provider: SandboxProvider) =>
        provider instanceof ManagedAgentsSandboxProvider
          ? managedBudgetBlock(db, runId)
          : undefined,
    }
  }
}

/**
 * Composition root: wiring only, no business logic. Builds the dependencies and
 * runs the Slack → collaboration → session → Slack mention→reply path.
 */
export async function main(): Promise<void> {
  const config = loadConfig()
  const logger = createLogger()
  const db = openDb(config.dbPath)
  const { allowlist, activity, timings } = wirePilotState(config, db, logger)
  const coordinator = coordinatorFor(db, config.anthropic)
  const { connectors, backlogFor, startRecovery } = wireConnectors(config, db, logger, activity)
  const { sandbox, publish } = wireSandbox(config, db)
  const mention = {
    config,
    allowlist,
    inputs: new SqliteInputStore(db),
    timings,
    activity,
    logger,
    connectors,
  }
  const dispatch: SlackTransportDeps['process'] = (event, acknowledge) => {
    // A concurrent mention can change the recovery target while we wait for Slack.
    const thread = { channelId: event.channelId, threadTs: replyThreadTs(event) }
    const publisher = slack.publisher
    const { checkBudget, ...client } = coordinator(event, thread.threadTs)
    return handleMention(
      {
        ...mention,
        ...client,
        publisher,
        backlog: backlogFor(event.eventId, thread, publisher),
        sandbox: {
          ...sandbox,
          progress: slack.progress,
          checkBudget,
          publishSkill: publish({ teamId: event.teamId, ...thread }, publisher),
        },
      },
      event,
      acknowledge,
    )
  }

  const slack = createSlackApp({
    config,
    rawEvents: new SqliteRawEventStore(db),
    logger,
    process: dispatch,
  })
  startRecovery(slack.publisher)
  await slack.app.start()
  logger.info({ channel: config.channel.channelId }, 'learnn-tag service started')
}

main().catch((error: unknown) => {
  createLogger().error({ err: error }, 'learnn-tag service failed to start')
  process.exitCode = 1
})
