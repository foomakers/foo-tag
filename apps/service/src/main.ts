import {
  createLogger,
  loadConfig,
  openDb,
  type AppConfig,
  type Db,
  type Logger,
} from '@learnn/shared'
import { MemoryProposals } from '@learnn/execution'
import {
  SqliteAllowlistStore,
  SqliteInputStore,
  SqlitePendingInputs,
  runAllowlistMigration,
  renderMemoryProposal,
  SqlitePublishLedger,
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
  type SlackTransportDeps,
  replyThreadTs,
  type SlackPublisher,
} from '@learnn/slack'
import {
  checkoutSkills,
  ManagedAgentsSandboxProvider,
  nodeGitRunner,
  type SandboxProvider,
} from '@learnn/execution'
import {
  answerBacklog,
  createBudget,
  handleMention,
  handleMessageChange,
  type MentionPipelineDeps,
  managedBudgetBlock,
  parseRepo,
  RealAnthropicClient,
  SandboxSkillExecutor,
  ThreadRuns,
  threadBudgetStatus,
} from '@learnn/session'
import { configuredProvider } from './sandbox.js'
import { publishCompletedRun } from './sandbox-result.js'
import { InMemoryJobStore, InMemoryRunCapabilityStore } from './stores.js'
import { startCommands, type SkillRuntime } from './skills.js'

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

function notifier(refs: Refs) {
  return (notice: ConnectorNotice): void => {
    if (!refs.publisher || !refs.thread) return
    void refs.publisher
      .publishInThread({ ...refs.thread, text: presentConnectorNotice(notice) })
      .catch(() => undefined)
  }
}
function openThreadInputs(db: Db) {
  const inputs = new SqliteInputStore(db)
  inputs.recoverLeased()
  return { inputs, runs: new ThreadRuns(new SqlitePendingInputs(db)) }
}

function threadHooks(
  deps: Pick<MentionPipelineDeps, 'config' | 'allowlist' | 'inputs' | 'pending'> & {
    runs: ThreadRuns
  },
  publisher: () => SlackPublisher,
) {
  const { config, allowlist, inputs, pending, runs } = deps
  return {
    processChange: (change: SlackMessageChange) =>
      handleMessageChange(
        { config, allowlist, inputs, ...(pending ? { pending } : {}), publisher: publisher() },
        change,
      ),
    isActiveThread: ({ teamId, channelId, threadTs }: SlackMessageEvent) =>
      threadTs !== undefined && runs.activeJobId(channelId, threadTs, teamId) !== undefined,
  }
}

type SandboxDeps = NonNullable<MentionPipelineDeps['sandbox']>

function sandboxFor(
  db: Db,
  logger: Logger,
  shared: Pick<SandboxDeps, 'provider' | 'execution' | 'jobs' | 'pending'>,
) {
  const publishCompleted = publishCompletedRun(db)
  return (live: Pick<SandboxDeps, 'checkBudget' | 'progress'>): SandboxDeps => ({
    ...shared,
    logger,
    publishCompleted,
    ...live,
  })
}

function jobWiring(db: Db, config: AppConfig, logger: Logger) {
  const { sandbox: shared, ...jobControl } = wireJobControl(config, logger, db)
  return { sandbox: sandboxFor(db, logger, shared), jobControl }
}

function githubBacklog({ github }: AppConfig) {
  return new RestGitHubBacklogApi(github.token ? { token: github.token } : {})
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

/** Each delivered event, including a queued one, is its own run (budget attribution). */
function runScope(
  coordinator: ReturnType<typeof coordinatorFor>,
  sandbox: ReturnType<typeof sandboxFor>,
  progress: () => SandboxDeps['progress'],
) {
  return (event: SlackMessageEvent) => {
    const { checkBudget, ...client } = coordinator(event, replyThreadTs(event))
    return { ...client, sandbox: sandbox({ checkBudget, progress: progress() }) }
  }
}

function channelAllowlist(db: Db, { channel }: AppConfig): SqliteAllowlistStore {
  runAllowlistMigration(db)
  const allowlist = new SqliteAllowlistStore(db)
  allowlist.seedFromConfig(channel)
  return allowlist
}

function mentionBase(
  db: Db,
  config: AppConfig,
  logger: Logger,
  connectors: { state: ConnectorStateStore; queue: WorkQueue },
) {
  const allowlist = channelAllowlist(db, config)
  return { config, allowlist, ...openThreadInputs(db), logger, connectors }
}

const memoryProposals = (db: Db, publisher: SlackPublisher) =>
  new MemoryProposals(publisher, renderMemoryProposal, new SqlitePublishLedger(db))

/**
 * Thread `stop`/`resume` and skills share one provider, so a stop reaches the session a later
 * mention started. Resolved lazily: an unavailable sandbox must not disable read-only replies.
 */
function wireJobControl(config: AppConfig, logger: Logger, db: Db) {
  const { channelId, repo } = config.channel
  let checkout: ReturnType<typeof checkoutSkills> | undefined
  const load = () => (checkout ??= checkoutSkills(repo, nodeGitRunner))
  const provider = configuredProvider(config, async () => {
    const { commit, skills } = await load()
    return { commit, skills: skills.runnable.map(skill => skill.name) }
  })
  try {
    provider(channelId)
  } catch {
    // Later routes retry; read-only replies never depend on the sandbox.
    logger.error({ event: 'sandbox.unavailable' }, 'Configured sandbox unavailable')
  }
  const execution = new InMemoryRunCapabilityStore()
  const jobs = new InMemoryJobStore()
  const pending = new SqlitePendingInputs(db)
  return {
    /** What the sandbox conversation shares with the thread controls. */
    sandbox: { provider, execution, jobs, pending },
    execution,
    jobs,
    pending,
    commandAllowlist: config.commandAllowlist,
    provider: { stop: (jobId: string) => provider(channelId).stop(jobId) },
    commands: {
      executor: {
        run: async (...args: Parameters<SandboxSkillExecutor['run']>) => {
          try {
            return await new SandboxSkillExecutor(provider(channelId)).run(...args)
          } catch {
            return { status: 'failed' as const, output: '', reason: 'open_failed' as const }
          }
        },
      },
      skills: async () => {
        try {
          return (await load()).skills
        } catch {
          checkout = undefined
          logger.error({ event: 'skills.unavailable' }, 'Bound checkout unavailable')
          return { runnable: [], errors: [] }
        }
      },
    },
  }
}

type Started = Awaited<ReturnType<typeof startCommands>>

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(r => {
    resolve = r
  })
  return { promise, resolve }
}

function recover(deps: {
  config: AppConfig
  connectors: Parameters<typeof scheduleRecovery>[0]['connectors']
  strictApi: Parameters<typeof scheduleRecovery>[0]['strictApi']
  logger: Logger
  refs: Refs
}): void {
  const { config, connectors, strictApi, logger, refs } = deps
  scheduleRecovery({
    connectors,
    strictApi,
    repo: parseRepo(config.channel.repo),
    botName: config.slack.botName,
    logger,
    refs,
    notify: notifier(refs),
  })
}

/**
 * Composition root: wiring only, no business logic. Builds the dependencies and
 * runs the Slack → collaboration → session → Slack mention→reply path.
 */
export async function main(
  config: AppConfig = loadConfig(),
  db: Db = openDb(config.dbPath),
  runtime?: SkillRuntime,
): Promise<void> {
  const logger = createLogger()
  const rawEvents = new SqliteRawEventStore(db)
  const coordinator = coordinatorFor(db, config.anthropic)
  const connectors = { state: new ConnectorStateStore(db), queue: new WorkQueue(db) }
  const refs: Refs = {}
  const wiring = jobWiring(db, config, logger)
  const { commands: shared, ...jobControl } = wiring.jobControl
  const strictApi = strict(githubBacklog(config))
  const mentionDeps = mentionBase(db, config, logger, connectors)
  const { promise: ready, resolve: resolveReady } = deferred<Started>()
  const dispatch: SlackTransportDeps['process'] = async (event, acknowledge) => {
    // A concurrent mention can change the recovery target while we wait for Slack.
    const thread = { channelId: event.channelId, threadTs: replyThreadTs(event) }
    const target = { publisher: slack.publisher, thread }
    const scope = runScope(coordinator, wiring.sandbox, () => slack.progress)
    return handleMention(
      {
        ...mentionDeps,
        ...scope(event),
        scope,
        memory,
        backlog: resilient({ strictApi, connectors, refs: target, notify: notifier(target) }),
        publisher: slack.publisher,
        ...jobControl,
        ...(await ready),
      },
      event,
      () => {
        refs.thread = thread
        return acknowledge?.()
      },
    )
  }

  const hooks = threadHooks({ ...mentionDeps, pending: jobControl.pending }, () => slack.publisher)
  const slack = createSlackApp({ config, rawEvents, logger, process: dispatch, ...hooks })
  const memory = memoryProposals(db, slack.publisher)
  resolveReady(
    await startCommands({ config, db, publisher: slack.publisher, logger }, runtime ?? shared),
  )
  refs.publisher = slack.publisher
  recover({ config, connectors, strictApi, logger, refs })
  await slack.app.start()
  logger.info({ channel: config.channel.channelId }, 'learnn-tag service started')
}

main().catch((error: unknown) => {
  createLogger().error({ err: error }, 'learnn-tag service failed to start')
  process.exitCode = 1
})
