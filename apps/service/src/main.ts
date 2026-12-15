import {
  createLogger,
  loadConfig,
  openDb,
  type AppConfig,
  type Db,
  type Logger,
} from '@learnn/shared'
import { selectBacklogApi } from './backlog-selection.js'
import { MemoryProposals, RunTracker } from '@learnn/execution'
import {
  SqliteAllowlistStore,
  SqliteInputStore,
  CLOSE_ACTION,
  SqlitePendingInputs,
  runAllowlistMigration,
  renderMemoryProposal,
  SqlitePublishLedger,
  presentConnectorNotice,
} from '@learnn/collaboration'
import {
  ConnectorError,
  ConnectorStateStore,
  declaredTrackerOf,
  probeAndResume,
  withRetry,
  type ConnectorRead,
  type BacklogApi,
  WorkQueue,
  type RepoRef,
  type ConnectorNotice,
} from '@learnn/connectors'
import {
  createSlackApp,
  type QuestionPublisher,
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
  createBudget,
  handleMention,
  handleMessageChange,
  type MentionPipelineDeps,
  managedBudgetBlock,
  type SkillCommandContext,
  type SkillRunInvocation,
  parseRepo,
  PilotActivity,
  QuestionBroker,
  readBacklogAnswer,
  RealAnthropicClient,
  SandboxQueue,
  SandboxSkillExecutor,
  SessionTimings,
  ThreadRuns,
  threadBudgetStatus,
  type BacklogQuery,
  linearRefinementProposal,
  refinementProposal,
  type RefinementRoute,
} from '@learnn/session'
import { configuredProvider } from './sandbox.js'
import { objectStoreFromEnv, publishCompletedRun } from './sandbox-result.js'
import { skillPublication } from './skill-result.js'
import { archivingSave, closeClick, lifecycleDeps } from './lifecycle.js'
import { trackerRouting } from './tracker-route.js'
import { InMemoryJobStore, InMemoryRunCapabilityStore } from './stores.js'
import { startCommands, type SkillRuntime } from './skills.js'

const RECOVERY_INTERVAL_MS = 60_000

type Refs = { publisher?: SlackPublisher; thread?: { channelId: string; threadTs: string } }

type Connectors = { state: ConnectorStateStore; queue: WorkQueue }
type Op =
  | { op: 'list'; state?: 'open' | 'closed' | 'all'; labels?: string[] }
  | { op: 'get'; n: number | string }
/** The mention a backlog read serves, so a replay credits the original event. */
type Source = { eventId: string; write: boolean }
type Queued = Op & { thread?: Refs['thread'] } & Partial<Source>

const GITHUB = 'github'

/** Strict view of the raw API: a failed read throws (ConnectorError carries the HTTP status). */
function strict(raw: BacklogApi): BacklogApi {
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
  strictApi: BacklogApi
  connectors: Connectors
  refs: Refs
  source?: Source
  notify: (n: ConnectorNotice) => void
}): BacklogApi {
  const { strictApi, connectors, refs, source, notify } = o
  const guard = async <T>(
    q: Op,
    run: () => Promise<ConnectorRead<T>>,
  ): Promise<ConnectorRead<T>> => {
    const queue = (): void => {
      connectors.queue.enqueue(
        GITHUB,
        JSON.stringify({ ...q, thread: refs.thread, ...source } satisfies Queued),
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
  strictApi: BacklogApi
  repo: RepoRef
  botName: string
  activity: PilotActivity
  logger: Logger
  refs: Refs
  notify: (n: ConnectorNotice) => void
}): void {
  const { connectors, strictApi, repo, botName, activity, logger, refs, notify } = o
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
      if (answered && q.eventId && q.write === false) activity.answered(q.eventId)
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

type Stores = { db: Db; trackers: ReturnType<typeof trackerRouting> }

function slackHooks(
  stores: Stores,
  mentionDeps: ReturnType<typeof mentionBase>,
  jobControl: Pick<
    ReturnType<typeof wireJobControl>,
    'pending' | 'jobs' | 'commandAllowlist' | 'provider'
  >,
  publisher: () => QuestionPublisher & SlackPublisher,
) {
  const { pending } = jobControl
  return {
    ...threadHooks({ ...mentionDeps, pending }, publisher),
    questionActions: questionBroker(stores, mentionDeps.allowlist, jobControl, {
      publisher,
      logger: mentionDeps.logger,
    }),
  }
}

type SandboxDeps = NonNullable<MentionPipelineDeps['sandbox']>

function sandboxFor(
  db: Db,
  logger: Logger,
  shared: Pick<SandboxDeps, 'provider' | 'execution' | 'jobs' | 'pending'>,
) {
  const publishCompleted = publishCompletedRun(db, objectStoreFromEnv())
  return (live: Pick<SandboxDeps, 'checkBudget' | 'progress'>): SandboxDeps => ({
    ...shared,
    logger,
    publishCompleted,
    ...live,
  })
}

const QUESTION_TTL_MS = 24 * 60 * 60 * 1000

/** Raised questions answer through buttons; the chosen option re-enters the run as a pending input. */
function questionBroker(
  { db, trackers }: Stores,
  allowlist: SqliteAllowlistStore,
  {
    pending,
    jobs,
    commandAllowlist,
    provider,
  }: Pick<ReturnType<typeof wireJobControl>, 'pending' | 'jobs' | 'commandAllowlist' | 'provider'>,
  { publisher, logger }: { publisher: () => QuestionPublisher & SlackPublisher; logger: Logger },
) {
  const close = closeClick({
    save: archivingSave(db, provider, objectStoreFromEnv()),
    jobs,
    commandAllowlist,
    publish: (q, text) =>
      publisher().publishInThread({ channelId: q.channelId, threadTs: q.threadTs, text }),
    onError: err => logger.error({ err }, 'close click failed'),
  })
  return new QuestionBroker({
    questions: trackers.questions,
    publisher: {
      postQuestion: post => publisher().postQuestion(post),
      resolveQuestion: (...args) => publisher().resolveQuestion(...args),
      postEphemeral: (...args) => publisher().postEphemeral(...args),
    },
    admins: channelId =>
      allowlist
        .list(channelId)
        .filter(e => e.isAdmin)
        .map(e => e.slackUserId),
    permit: close.permit,
    handBack: q => {
      if (q.action === CLOSE_ACTION) void close.handBack(q)
      else if (!trackers.answered(q))
        pending.append(q.jobId, `Answer to "${q.prompt}": ${q.chosenOption}`)
    },
    ttlMs: QUESTION_TTL_MS,
  })
}

function jobWiring(
  config: AppConfig,
  logger: Logger,
  stores: { db: Db; trackers: ReturnType<typeof trackerRouting> },
  publisher: () => SlackPublisher & QuestionPublisher,
) {
  const { sandbox: shared, ...jobControl } = wireJobControl(config, logger, stores, publisher)
  return { sandbox: sandboxFor(stores.db, logger, shared), jobControl }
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

function pilotState(db: Db, config: AppConfig, logger: Logger) {
  const tracker = new RunTracker()
  return {
    tracker,
    allowlist: channelAllowlist(db, config),
    timings: new SessionTimings(db, Date.now, logger),
    activity: new PilotActivity(db, logger),
    sandboxQueue: new SandboxQueue(tracker),
  }
}

function mentionBase(
  db: Db,
  config: AppConfig,
  logger: Logger,
  extras: { connectors: Connectors } & ReturnType<typeof pilotState>,
) {
  return { config, ...openThreadInputs(db), logger, ...extras }
}

/** One backlog connector per mention; a replay credits and answers in the original thread. */
function backlogFor(
  shared: { strictApi: BacklogApi; connectors: Connectors; refs: Refs },
  event: SlackMessageEvent,
  publisher: SlackPublisher,
) {
  const thread = { channelId: event.channelId, threadTs: replyThreadTs(event) }
  const target = { publisher, thread }
  return ({ write }: BacklogQuery) => {
    // A concurrent mention can change the recovery target while we wait for Slack.
    shared.refs.thread = thread
    return resilient({
      ...shared,
      refs: target,
      source: { eventId: event.eventId, write },
      notify: notifier(target),
    })
  }
}

const memoryProposals = (db: Db, publisher: SlackPublisher) =>
  new MemoryProposals(publisher, renderMemoryProposal, new SqlitePublishLedger(db))

function checkedProvider(
  config: AppConfig,
  logger: Logger,
  load: () => ReturnType<typeof checkoutSkills>,
) {
  const provider = configuredProvider(config, async () => {
    const { commit, skills } = await load()
    return { commit, skills: skills.runnable.map(skill => skill.name) }
  })
  try {
    provider(config.channel.channelId)
  } catch {
    // Later routes retry; read-only replies never depend on the sandbox.
    logger.error({ event: 'sandbox.unavailable' }, 'Configured sandbox unavailable')
  }
  return provider
}

const withTeam = (route: RefinementRoute, team?: string): RefinementRoute =>
  route.kind === 'write' && team ? { ...route, team } : route

/** A completed refinement writes through the tracker resolved from the repo declaration, the channel's answer or a thread question. */
function publishSkillVia(
  load: () => ReturnType<typeof checkoutSkills>,
  publish: ReturnType<typeof skillPublication>,
  publisher: () => SlackPublisher,
  trackers: ReturnType<typeof trackerRouting>,
) {
  return async (
    ctx: SkillCommandContext,
    invocation: SkillRunInvocation,
    jobId: string,
    output: string,
  ) => {
    const thread = { teamId: ctx.teamId ?? '', channelId: ctx.channelId, threadTs: ctx.threadTs }
    // Only a refinement write needs a tracker; any other skill result publishes as is.
    const t = { ...thread, jobId, userId: ctx.userId }
    const checked = await load().catch(() => undefined)
    const linearTeam = checked?.linearTeam
    const route =
      refinementProposal(invocation, output) || linearRefinementProposal(invocation, output)
        ? await trackers.route(t, checked?.adoption ?? '').catch(() => undefined)
        : undefined
    const publishWith = () => publish(thread, publisher())
    // Hold: publish and save the run now ("held"); only the write waits for the answer.
    if (route?.kind === 'hold') {
      trackers.hold(t, r =>
        publishWith()
          .late(invocation, jobId, output, withTeam(r, linearTeam))
          .catch(e =>
            publisher().publishInThread({
              ...thread,
              text: `Issue update failed after the tracker answer: ${e instanceof Error ? e.message : String(e)}`,
            }),
          ),
      )
    }
    return publishWith().publish(invocation, jobId, output, route && withTeam(route, linearTeam))
  }
}

/**
 * Thread `stop`/`resume` and skills share one provider, so a stop reaches the session a later
 * mention started. Resolved lazily: an unavailable sandbox must not disable read-only replies.
 */
function wireJobControl(
  config: AppConfig,
  logger: Logger,
  { db, trackers }: { db: Db; trackers: ReturnType<typeof trackerRouting> },
  publisher: () => SlackPublisher & QuestionPublisher,
) {
  const { channelId, repo } = config.channel
  let checkout: ReturnType<typeof checkoutSkills> | undefined
  const load = () => (checkout ??= checkoutSkills(repo, nodeGitRunner))
  const provider = checkedProvider(config, logger, load)
  const execution = new InMemoryRunCapabilityStore()
  const jobs = new InMemoryJobStore()
  const pending = new SqlitePendingInputs(db)
  const publish = skillPublication(db, repo)
  return {
    /** What the sandbox conversation shares with the thread controls. */
    sandbox: { provider, execution, jobs, pending },
    execution,
    jobs,
    pending,
    commandAllowlist: config.commandAllowlist,
    provider: {
      stop: (jobId: string) => provider(channelId).stop(jobId),
      result: (jobId: string) => provider(channelId).result(jobId),
    },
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
      publishSkill: publishSkillVia(load, publish, publisher, trackers),
      skills: async () => {
        try {
          return (await load()).skills
        } catch {
          checkout = undefined
          logger.error({ event: 'skills.unavailable' }, 'Bound checkout unavailable')
          return { runnable: [], errors: [], unavailable: true }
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
  activity: PilotActivity
  logger: Logger
  refs: Refs
}): void {
  const { config, connectors, strictApi, activity, logger, refs } = deps
  scheduleRecovery({
    connectors,
    strictApi,
    repo: parseRepo(config.channel.repo),
    botName: config.slack.botName,
    activity,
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
  config: AppConfig = loadConfig(process.env, declaredTrackerOf(process.cwd())),
  db: Db = openDb(config.dbPath),
  runtime?: SkillRuntime,
): Promise<void> {
  const logger = createLogger()
  const rawEvents = new SqliteRawEventStore(db)
  const coordinator = coordinatorFor(db, config.anthropic)
  const connectors = { state: new ConnectorStateStore(db), queue: new WorkQueue(db) }
  const refs: Refs = {}
  const stores = { db, trackers: trackerRouting(db, () => slack.publisher) }
  const wiring = jobWiring(config, logger, stores, () => slack.publisher)
  const { commands: shared, ...jobControl } = wiring.jobControl
  // The repo declaration (#43) picks the connector; a contradicting env fails fast at start.
  const strictApi = strict(selectBacklogApi(config))
  const pilot = pilotState(db, config, logger)
  const mentionDeps = mentionBase(db, config, logger, { connectors, ...pilot })
  const { promise: ready, resolve: resolveReady } = deferred<Started>()
  const dispatch: SlackTransportDeps['process'] = async (event, acknowledge) => {
    const scope = runScope(coordinator, wiring.sandbox, () => slack.progress)
    return handleMention(
      {
        ...mentionDeps,
        ...scope(event),
        scope,
        memory,
        backlog: backlogFor({ strictApi, connectors, refs }, event, slack.publisher),
        publisher: slack.publisher,
        lifecycle,
        ...jobControl,
        ...(await ready),
      },
      event,
      acknowledge,
    )
  }
  const hooks = slackHooks(stores, mentionDeps, jobControl, () => slack.publisher)
  const lifecycle = lifecycleDeps(db, () => hooks.questionActions, jobControl.provider)
  const slack = createSlackApp({ config, rawEvents, logger, process: dispatch, ...hooks })
  const memory = memoryProposals(db, slack.publisher)
  const commands = await startCommands(
    { config, db, publisher: slack.publisher, logger, ...pilot },
    runtime ?? shared,
  )
  resolveReady(commands)
  refs.publisher = slack.publisher
  recover({ config, connectors, strictApi, activity: pilot.activity, logger, refs })
  await slack.app.start()
  logger.info({ channel: config.channel.channelId }, 'learnn-tag service started')
}

main().catch((error: unknown) => {
  createLogger().error({ err: error }, 'learnn-tag service failed to start')
  process.exitCode = 1
})
