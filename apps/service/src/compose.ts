import { routePersonalMessage, type PersonalControl } from './personal-chat.js'
import { parsePersonalCommand } from './runner/personal-request.js'
import { readUncertainOperationList } from '@learnn/integrity'
import {
  type AppConfig,
  type Logger,
  type ChannelChange,
  type ChannelMessage,
  type ConversationPublisher,
  type QuestionPublisher,
  replyThreadTs,
  seedBindings,
  seedPi,
  type AllowlistStore,
  type InputStore,
  type TrackerId,
  type StoragePorts,
  environmentSeed,
  loadSandboxConfig,
  type ProviderId,
  type ProviderSettings,
  type ThreadReply,
} from '@learnn/shared'
import type { Selected } from './storage-select.js'
import { routedBacklogApi } from './backlog-selection.js'
import { connectorToolsFor, lookupMarker } from './connector-tools.js'
import { resilient, trackerFor, type Connectors, type Queued, type Refs } from './resilient.js'
import { MemoryProposals, RunTracker } from '@learnn/execution'
import type { ResumeCore } from './lambda/continue.js'
import {
  CLOSE_ACTION,
  LINK_ACTION,
  UNLINK_ACTION,
  applyTune,
  authorize,
  bindingReader,
  boundRepo,
  completeRepository,
  isCommandAuthorized,
  isRepositoryQuestion,
  renderMemoryProposal,
  presentConnectorNotice,
  presentRepositorySetup,
  presentSessionOpenFailed,
  presentUnauthorized,
  presentTrackerSaved,
  type ApplyTuneDeps,
  type Question,
  type TuneSave,
} from '@learnn/collaboration'
import {
  ConnectorError,
  probeAndResume,
  type ConnectorRead,
  type BacklogApi,
  type RepoRef,
  type ConnectorNotice,
  type GitHubTokenSource,
  writeConnectorsFromEnv,
} from '@learnn/connectors'
import {
  checkoutSkills,
  NodeDockerRuntime,
  nodeGitRunner,
  type SandboxProvider,
} from '@learnn/execution'
import {
  createBudget,
  composePersonalSubscriptions,
  endCrashedSandboxes,
  handleMention,
  handleMessageChange,
  jobKey,
  stopIdleSandbox,
  type ThreadSandboxes,
  handlePassiveReply,
  mayHaveSandbox,
  runConversation,
  threadContext,
  type ConversationRun,
  resolveModel,
  routeFollowingMessage,
  type BacklogTracker,
  type MentionPipelineDeps,
  type SkillCommandContext,
  type SkillRunInvocation,
  parseRepo,
  PilotActivity,
  QuestionBroker,
  readBacklogAnswer,
  SandboxQueue,
  SessionTimings,
  ThreadRuns,
  threadBudgetStatus,
  type BacklogQuery,
  linearRefinementProposal,
  refinementProposal,
  type RefinementRoute,
  type RepositoryDeps,
  type ModelChoice,
  type ModelClient,
  type ModelSettingsDeps,
} from '@learnn/session'
import { modelClientFor } from './model-client.js'
import { connectorKeys, providerKey } from './provider-access.js'
import {
  budgetJob,
  managedBlock,
  modelSettingsFor,
  plannedExecutor,
  sandboxControls,
  sandboxStarts,
  type SandboxOptions,
  type SandboxStarts,
} from './sandbox-wiring.js'
import { objectStoreFromEnv, publishCompletedRun } from './sandbox-result.js'
import { skillPublication } from './skill-result.js'
import { linkClick } from './account-links.js'
import { environmentDeps } from './environments.js'
import { tuneScopes } from './tune-scope.js'
import { archivingSave, closeClick, lifecycleDeps } from './lifecycle.js'
import { bootOperations } from './operations.js'
import { trackerRouting } from './tracker-route.js'
import {
  backlogTrackers,
  configuredTracker,
  isAllowedAnywhere,
  repositoriesReader,
  type ChannelRepositoriesReader,
} from './repositories.js'
import { InMemoryJobStore, InMemoryRunCapabilityStore } from './stores.js'
import {
  repositorySnapshot,
  startCommands,
  UNBOUND,
  type RuntimeOption,
  type SkillRuntime,
} from './skills.js'
import {
  appTokensFor,
  cloneUrlFor,
  githubAccessNotice,
  githubTokensFor,
  issueWriteTokenFor,
  remoteHeadFor,
  type GitHubSource,
} from './github-access.js'
import type { SlackTransportDeps } from '@learnn/slack'
import type { Chat } from './chat.js'

const RECOVERY_INTERVAL_MS = 60_000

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

function replayQuery(q: Queued) {
  const write = q.write === true
  return q.op === 'get'
    ? { issueNumber: q.n, state: 'open' as const, labels: [], write }
    : { state: q.state ?? 'open', labels: q.labels ?? [], write }
}

/** The repository a queued read replays on; undefined once its channel may no longer use it. */
function replayRepository(
  { repo }: Queued,
  { allowed, defaultRepo }: Awaited<ReturnType<ChannelRepositoriesReader>>,
): string | undefined {
  const name = repo ? `${repo.owner}/${repo.name}` : defaultRepo
  return name && allowed.includes(name) ? name : undefined
}

async function deferReplay(
  q: Queued,
  { publisher }: Refs,
  logger: Logger,
): Promise<void | 'blocked'> {
  if (!publisher || !q.thread) return 'blocked'
  try {
    await publisher.publishInThread({ ...q.thread, text: presentRepositorySetup() })
  } catch (error) {
    logger.warn(
      {
        event: 'connector.replay_setup_publish_failed',
        ...q.thread,
        eventId: q.eventId,
        error: error instanceof Error ? error.name : typeof error,
      },
      'queued read blocked after repository setup reply failed',
    )
    return 'blocked'
  }
}

interface RecoveryDeps {
  connectors: Connectors
  strictApi: BacklogApi
  apiFor: (tracker: BacklogTracker) => BacklogApi
  channels: AppConfig['channels']
  repositories: ChannelRepositoriesReader
  repos: RepoRef[]
  trackerOf: (repo: RepoRef) => string
  botName: string
  activity: PilotActivity
  logger: Logger
  refs: Refs
  notify: (n: ConnectorNotice) => void
}

/** Replays a queued read on its own repository and tracker, while its channel may still use it. */
function replayHandler(o: RecoveryDeps) {
  const { strictApi, apiFor, channels, repositories, botName, activity, logger, refs } = o
  return async (payload: string): Promise<void | 'blocked'> => {
    const q = JSON.parse(payload) as Queued
    const { thread } = q
    if (!thread) return 'blocked'
    const listed = await repositories(thread.channelId)
    if (!listed.allowed.length)
      return channels.some(c => c.channelId === thread.channelId)
        ? deferReplay(q, refs, logger)
        : 'blocked'
    const repo = replayRepository(q, listed)
    if (!repo) return 'blocked'
    const backlog = q.tracker ? apiFor(q.tracker) : strictApi
    const { text, answered } = await readBacklogAnswer(
      { backlog, repo: parseRepo(repo), botName },
      replayQuery(q),
    )
    logger.info({ event: 'connector.replay' }, 'replayed queued connector work')
    if (!refs.publisher) return
    await refs.publisher.publishInThread({ ...thread, text })
    if (answered && q.eventId && q.write === false) void activity.answered(q.eventId)
  }
}

/** One cheap read on the next queued item's repository and tracker; false when none can replay. */
async function probeQueued(o: RecoveryDeps, connector: string): Promise<boolean> {
  const item = await o.connectors.queue.peek(connector)
  if (!item) return false
  const q = JSON.parse(item.payload) as Queued
  const repo = q.thread && replayRepository(q, await o.repositories(q.thread.channelId))
  if (!repo) return false
  const api = q.tracker ? o.apiFor(q.tracker) : o.strictApi
  await api.listIssues(parseRepo(repo), { state: 'open' })
  return true
}

/** Recovery: notices go to the most recent active thread. */
function scheduleRecovery(o: RecoveryDeps): void {
  const { connectors, strictApi, trackerOf, notify } = o
  const recovery = {
    ...connectors,
    handler: replayHandler(o),
    notify,
  }
  const probe = async (connector: string): Promise<void> => {
    if (await probeQueued(o, connector)) return
    for (const repo of o.repos.filter(r => trackerOf(r) === connector))
      await strictApi.listIssues(repo, { state: 'open' })
  }
  setInterval(() => {
    void connectors.state
      .list()
      .then(list => {
        for (const c of list) {
          if (c.status === 'unavailable') {
            void probeAndResume(c.connector, () => probe(c.connector), recovery).catch(
              () => undefined,
            )
          }
        }
      })
      .catch(() => undefined)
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
async function openThreadInputs({ inputs, pendingInputs }: StoragePorts['collaboration']) {
  await inputs.recoverLeased()
  return { inputs, runs: new ThreadRuns(pendingInputs) }
}

function threadHooks(
  deps: Pick<
    MentionPipelineDeps,
    'config' | 'channels' | 'allowlist' | 'inputs' | 'pending' | 'jobs' | 'logger'
  > & {
    repositories: ThreadRepositories
    runs: ThreadRuns
    inputs: InputStore
  },
  publisher: () => ConversationPublisher,
) {
  const { config, channels, allowlist, inputs, pending } = deps
  const routing = { ...deps, followHours: config.slackThreadFollowHours }
  const route = (message: ChannelMessage) => routeFollowingMessage(routing, message)
  return {
    processChange: (change: ChannelChange) =>
      handleMessageChange(
        {
          config,
          channels,
          allowlist,
          inputs,
          ...(pending ? { pending } : {}),
          publisher: publisher(),
        },
        change,
      ),
    routeSlackMessage: route,
    isActiveThread: async (message: ChannelMessage) =>
      (await route({ ...message, addressed: false })).kind !== 'ignore',
  }
}

/** What the core reads of repositories before the chat clients exist. */
type ThreadRepositories = Pick<RepositoryDeps, 'ofChannel' | 'threads'>

/** The mention pipeline's dependencies that outlive one message. */
type MentionBase = Awaited<ReturnType<typeof mentionBase>> &
  Pick<MentionPipelineDeps, 'repositoryAccess'> & {
    repositories: ThreadRepositories
    sandboxes: ThreadSandboxes
  }

type Stores = { ports: StoragePorts; trackers: ReturnType<typeof trackerRouting> }

export function slackHooks(
  stores: Stores,
  mentionDeps: MentionBase,
  jobControl: ClickControl,
  publisher: () => QuestionPublisher & ConversationPublisher,
) {
  const { pending } = jobControl
  return {
    ...threadHooks({ ...mentionDeps, pending, jobs: jobControl.jobs }, publisher),
    questionActions: questionBroker(stores, mentionDeps, jobControl, publisher),
  }
}

type SandboxDeps = NonNullable<MentionPipelineDeps['sandbox']>

function sandboxFor(
  ports: StoragePorts,
  logger: Logger,
  shared: Pick<SandboxDeps, 'provider' | 'execution' | 'jobs' | 'pending'>,
) {
  const publishCompleted = publishCompletedRun(ports, objectStoreFromEnv())
  return (live: Pick<SandboxDeps, 'checkBudget' | 'progress'>): SandboxDeps => ({
    ...shared,
    logger,
    publishCompleted,
    ...live,
  })
}

/** The answered proposal → the thread's text, after every check is made again, then the held request. */
function repositoryAnswer(
  { repositories, repositoryAccess, inputs }: MentionBase,
  rerun: ClickControl['rerun'],
  publish: (q: Question, text: string) => Promise<void>,
) {
  const { threads, ofChannel } = repositories
  const access = repositoryAccess && ((repo: string) => repositoryAccess(parseRepo(repo), 'read'))
  const deps = { threads, repositories: ofChannel, access, inputs }
  return async (q: Question) => {
    const { text, request } = await completeRepository(deps, q)
    await publish(q, text)
    if (request) await rerun(request)
  }
}

const QUESTION_TTL_MS = 24 * 60 * 60 * 1000

type ClickControl = Pick<
  ReturnType<typeof wireJobControl>,
  'pending' | 'jobs' | 'commandAllowlist' | 'provider'
> & {
  /** Starts a held request without waiting for its run: the click is not acknowledged yet. */
  rerun: (request: ChannelMessage) => void | Promise<void>
  /** Serverless: the process freezes once the click returns, so its close must be over by then. */
  awaitClose: boolean
}

/** Raised questions answer through buttons; the chosen option re-enters the run as a pending input. */
function questionBroker(
  { ports, trackers }: Stores,
  mentionDeps: MentionBase,
  { pending, jobs, commandAllowlist, provider, rerun, awaitClose }: ClickControl,
  publisher: () => QuestionPublisher & ConversationPublisher,
) {
  const { allowlist, logger } = mentionDeps
  const publish = ({ channelId, threadTs }: Question, text: string) =>
    publisher().publishInThread({ channelId, threadTs, text })
  const close = closeClick({
    save: archivingSave(ports.integrity, provider, objectStoreFromEnv()),
    jobs,
    commandAllowlist,
    publish,
    endSandbox: async q => {
      const stop = (sandboxId: string) => provider.stop(sandboxId, q.channelId)
      return stopIdleSandbox({ sandboxes: mentionDeps.sandboxes, stop }, q)
    },
    onError: err => logger.error({ err }, 'close click failed'),
  })
  const link = linkClick({
    store: ports.collaboration.identityLinks,
    publish,
    onError: err => logger.error({ err }, 'link confirmation failed'),
  })
  const confirmRepository = repositoryAnswer(mentionDeps, rerun, publish)
  return new QuestionBroker({
    questions: trackers.questions,
    publisher: {
      postQuestion: post => publisher().postQuestion(post),
      resolveQuestion: (...args) => publisher().resolveQuestion(...args),
      postEphemeral: (...args) => publisher().postEphemeral(...args),
    },
    admins: async channelId =>
      (await allowlist.list(channelId)).filter(e => e.isAdmin).map(e => e.slackUserId),
    permit: close.permit,
    handBack: async q => {
      if (q.action === LINK_ACTION || q.action === UNLINK_ACTION) await link(q)
      else if (q.action === CLOSE_ACTION) {
        const closed = close.handBack(q)
        if (awaitClose) await closed
      } else if (isRepositoryQuestion(q)) await confirmRepository(q)
      else if (!(await trackers.answered(q)))
        await pending.append(q.jobId, `Answer to "${q.prompt}": ${q.chosenOption}`)
    },
    ttlMs: QUESTION_TTL_MS,
  })
}

function jobWiring(
  { config, logger }: { config: AppConfig; logger: Logger },
  stores: Stores,
  publisher: () => ConversationPublisher & QuestionPublisher,
  o: CheckoutOptions,
) {
  const { sandbox: shared, ...jobControl } = wireJobControl(
    { config, logger },
    stores,
    publisher,
    o,
  )
  return { sandbox: sandboxFor(stores.ports, logger, shared), jobControl }
}

/** Applies a Tune save queued by the console and notes it in the thread. */
function tuneApplier(config: AppConfig, ports: StoragePorts, publisher: ConversationPublisher) {
  const { identityLinks, allowlist, threadSettings, publishLedger } = ports.collaboration
  const deps: ApplyTuneDeps = {
    links: identityLinks,
    allowlist,
    threads: threadSettings,
    channels: ports.config,
    ledger: publishLedger,
    config: config.link,
    scopeOf: tuneScopes(config, ports.config),
    repositories: repositoriesReader(config, ports.config),
    environments: environmentDeps(config, ports.config),
    publish: note => publisher.publishInThread(note),
  }
  return (save: TuneSave) => applyTune(deps, save)
}

function coordinatorFor(
  ports: StoragePorts,
  { logger, key }: { logger: Logger; key: (s: ProviderSettings, p: ProviderId) => Promise<string> },
  { access, threads, channels }: ModelSettingsDeps,
) {
  const store = ports.session
  const budget = createBudget({ store, logger })
  return (event: ChannelMessage, threadTs: string) => {
    const jobId = budgetJob({ ...event, threadTs })
    const runId = `${jobId}/${event.eventId}`
    const run = { runId, jobId }
    const resolve = async () => {
      const [{ settings, isOn }, thread, channel] = await Promise.all([
        access(),
        threads.getThreadSettings({ teamId: event.teamId, channelId: event.channelId, threadTs }),
        channels.getChannelDefaults(event.channelId),
      ])
      const org = resolveModel(settings, {}, isOn)
      return { settings, chosen: resolveModel(settings, thread, isOn, channel), org }
    }
    const clientFor = async (settings: ProviderSettings, choice: ModelChoice) => {
      if (!choice.ok) throw new Error(`model ${choice.requested} is not available`)
      return modelClientFor(await key(settings, choice.model.provider), choice, budget, run)
    }
    return {
      // Triage: the org default model, without effort; the thread's when the default is off.
      anthropic: {
        complete: async (...request: Parameters<ModelClient['complete']>) => {
          const { settings, chosen, org } = await resolve()
          const client = await clientFor(settings, org.ok ? { ok: true, model: org.model } : chosen)
          return client.complete(...request)
        },
      },
      answerModel: async () => {
        const { settings, chosen } = await resolve()
        return chosen.ok ? { ok: true as const, client: await clientFor(settings, chosen) } : chosen
      },
      budget: async () => {
        const { settings, chosen } = await resolve()
        const { defaultModel: id, models } = settings
        const byDefault = { id, provider: models.find(m => m.id === id)?.provider }
        return threadBudgetStatus(store, jobId, chosen.ok ? chosen.model : byDefault)
      },
      checkBudget: (provider: SandboxProvider) => managedBlock(ports, provider, runId),
    }
  }
}

/** Each delivered event, including a queued one, is its own run (budget attribution). */
function runScope(
  coordinator: ReturnType<typeof coordinatorFor>,
  sandbox: ReturnType<typeof sandboxFor>,
  progress: () => SandboxDeps['progress'],
) {
  return (event: ChannelMessage) => {
    const { checkBudget, ...client } = coordinator(event, replyThreadTs(event))
    return { ...client, sandbox: sandbox({ checkBudget, progress: progress() }) }
  }
}

async function channelAllowlist(
  allowlist: AllowlistStore,
  { channels }: AppConfig,
): Promise<AllowlistStore> {
  for (const binding of channels) await allowlist.seedFromConfig(binding)
  return allowlist
}

async function pilotState(ports: StoragePorts, config: AppConfig, logger: Logger) {
  const tracker = new RunTracker()
  return {
    tracker,
    allowlist: await channelAllowlist(ports.collaboration.allowlist, config),
    timings: new SessionTimings(ports.session, Date.now, logger),
    activity: new PilotActivity(ports.session, logger),
    sandboxQueue: new SandboxQueue(tracker),
  }
}

async function mentionBase(
  ports: StoragePorts,
  config: AppConfig,
  logger: Logger,
  extras: { connectors: Connectors } & Awaited<ReturnType<typeof pilotState>>,
) {
  return {
    config,
    channels: bindingReader(ports.config, {
      onError: err => logger.warn({ event: 'bindings.unavailable', err }, 'channel gate closed'),
    }),
    identityLinks: ports.collaboration.identityLinks,
    patches: ports.execution.patches,
    ...(await openThreadInputs(ports.collaboration)),
    logger,
    ...extras,
    uncertainOperations: async () => {
      const list = await readUncertainOperationList(ports.integrity)
      if (!list.available) return []
      return list.value.map(lookupMarker(await ports.config.listConnectors()))
    },
  }
}

/** One backlog connector per mention; a replay credits and answers in the original thread. */
function backlogFor(
  shared: {
    strictApi: BacklogApi
    apiFor: (tracker: BacklogTracker) => BacklogApi
    connectors: Connectors
    refs: Refs
    trackerOf: (repo: RepoRef) => string
  },
  event: ChannelMessage,
  publisher: ConversationPublisher,
) {
  const thread = { channelId: event.channelId, threadTs: replyThreadTs(event) }
  const target = { publisher, thread }
  return ({ write }: BacklogQuery, tracker?: BacklogTracker) => {
    // A concurrent mention can change the recovery target while we wait for Slack.
    shared.refs.thread = thread
    return resilient({
      ...shared,
      ...(tracker && { strictApi: shared.apiFor(tracker), trackerOf: () => tracker.id }),
      refs: target,
      source: { eventId: event.eventId, write, ...(tracker && { tracker }) },
      notify: notifier(target),
    })
  }
}

const memoryProposals = (ports: StoragePorts, publisher: ConversationPublisher) =>
  new MemoryProposals(publisher, renderMemoryProposal, ports.collaboration.publishLedger)

const withTeam = (route: RefinementRoute, team?: string): RefinementRoute =>
  route.kind === 'write' && team ? { ...route, team } : route

/** A completed refinement writes through the tracker resolved from the repo declaration, the channel's answer or a thread question. */
function publishSkillVia(
  { checkout: load, configured }: { checkout: Checkout; configured: TrackerId | undefined },
  /** Asked when the run publishes: the write carries the credentials in force then. */
  publication: () => Promise<ReturnType<typeof skillPublication>>,
  publisher: () => ConversationPublisher,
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
    const t = { ...thread, repo: invocation.repo, jobId, userId: ctx.userId }
    const checked = await load().catch(() => undefined)
    const linearTeam = checked?.linearTeam
    const route =
      refinementProposal(invocation, output) || linearRefinementProposal(invocation, output)
        ? await trackers.route(t, checked?.adoption, { configured }).catch(() => undefined)
        : undefined
    const publishWith = async () => (await publication())(thread, publisher())
    // Hold: publish and save the run now ("held"); only the write waits for the answer.
    if (route?.kind === 'hold') {
      trackers.hold(t, r =>
        publishWith()
          .then(p => p.late(invocation, jobId, output, withTeam(r, linearTeam)))
          .catch(e =>
            publisher().publishInThread({
              ...thread,
              text: `Issue update failed after the tracker answer: ${e instanceof Error ? e.message : String(e)}`,
            }),
          ),
      )
    }
    const { publish } = await publishWith()
    return publish(invocation, jobId, output, route && withTeam(route, linearTeam))
  }
}

type Snapshot = Awaited<ReturnType<typeof checkoutSkills>>
type Checkout = () => Promise<Snapshot>

/** One lazy checkout per repository, read again when `remoteHead` reports another commit. */
function checkoutsFor(
  read: (repo: string) => Promise<Snapshot>,
  remoteHead?: (repo: string) => Promise<string | undefined>,
): (repo: string) => Checkout {
  const checkouts = new Map<string, Checkout>()
  const open = (repo: string): Checkout => {
    let snapshot: Snapshot | undefined
    let pending: Promise<Snapshot> | undefined
    return async () => {
      if (snapshot && !pending) {
        const head = await remoteHead?.(repo)
        // An unreadable head keeps the last snapshot.
        if (!head || head === snapshot.commit) return snapshot
      }
      pending ??= read(repo)
        .then(fresh => (snapshot = fresh))
        .finally(() => (pending = undefined))
      return pending
    }
  }
  return repo => {
    const checkout = checkouts.get(repo) ?? open(repo)
    checkouts.set(repo, checkout)
    return checkout
  }
}

/** One repository's catalogue, provider executor and publication, for a channel that may use it. */
function bindingRuntime(
  { channelId, repo }: { channelId: string; repo: string },
  checkout: Checkout,
  o: SandboxStarts & { logger: Logger } & Stores & {
      publisher: () => ConversationPublisher
      githubWrite: () => Promise<GitHubTokenSource | undefined>
      config: AppConfig
    },
): SkillRuntime {
  const { config, logger, ports, trackers, publisher } = o
  return {
    skills: async () => {
      try {
        return (await checkout()).skills
      } catch {
        logger.error({ event: 'skills.unavailable' }, 'Bound checkout unavailable')
        return { runnable: [], errors: [], unavailable: true }
      }
    },
    executor: plannedExecutor({ channelId, repo }, o),
    publishSkill: publishSkillVia(
      { checkout, configured: configuredTracker(config, repo) },
      async () => skillPublication(ports, repo, await o.githubWrite()),
      publisher,
      trackers,
    ),
  }
}

/** One runtime per channel and repository; without `repo`, the channel binding's own. */
function runtimesFor(
  deps: Parameters<typeof bindingRuntime>[2],
  checkoutOf: ReturnType<typeof checkoutsFor>,
) {
  const runtimes = new Map<string, SkillRuntime>()
  return (channelId: string, repo = boundRepo(deps.config, channelId)): SkillRuntime => {
    if (repo === undefined) return UNBOUND
    const key = JSON.stringify([channelId, repo])
    const runtime = runtimes.get(key) ?? bindingRuntime({ channelId, repo }, checkoutOf(repo), deps)
    runtimes.set(key, runtime)
    return runtime
  }
}

/**
 * Thread `stop`/`resume` and skills share the channel's provider, so a stop reaches the session a
 * later mention started. Each repository has its own checkout, catalogue and publication.
 * Resolved lazily: an unavailable sandbox must not disable read-only replies.
 */
function wireJobControl(
  { config, logger }: { config: AppConfig; logger: Logger },
  { ports, trackers }: Stores,
  publisher: () => ConversationPublisher & QuestionPublisher,
  o: CheckoutOptions,
) {
  const { githubTokens: tokens } = o
  const cloneUrl = cloneUrlFor(config, tokens)
  const checkoutOf = checkoutsFor(
    o.checkout ??
      (async repo =>
        (await appTokensFor(config, tokens))
          ? repositorySnapshot(cloneUrl, repo)
          : checkoutSkills(repo, nodeGitRunner)),
    remoteHeadFor(config, tokens),
  )
  const source = {
    isAllowed: (repo: string) => isAllowedAnywhere(config, ports.config, repo),
    checkout: (repo: string) => checkoutOf(repo)(),
    cloneUrl,
  }
  const tell = (reply: ThreadReply) => publisher().publishInThread(reply)
  const starts = sandboxStarts({ config, logger }, ports, source, { ...o, tell })
  const execution = new InMemoryRunCapabilityStore()
  const jobs = new InMemoryJobStore()
  const pending = ports.collaboration.pendingInputs
  const githubWrite = () => issueWriteTokenFor(config, tokens)
  const runtimeFor = runtimesFor(
    { ...starts, config, logger, ports, trackers, publisher, githubWrite },
    checkoutOf,
  )
  return {
    /** What the sandbox conversation shares with the thread controls. */
    sandbox: { provider: starts.provider, execution, jobs, pending },
    execution,
    jobs,
    pending,
    commandAllowlist: config.commandAllowlist,
    ...sandboxControls(starts),
    runtimeFor,
    declaration: (repo: string) => checkoutOf(repo)(),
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

function recover({ connectors, strictApi, backlogDeps, pilot, mentionDeps, refs }: Parts): void {
  const { config, logger, repositories } = mentionDeps
  const { apiFor, trackerOf } = backlogDeps
  const repos = [...new Set(config.channels.map(b => b.repo))]
    .filter(repo => repo !== undefined)
    .map(parseRepo)
  scheduleRecovery({
    ...{ connectors, strictApi, apiFor, trackerOf, repos, logger, refs },
    channels: config.channels,
    repositories: repositories.ofChannel,
    botName: config.channel.botName,
    activity: pilot.activity,
    notify: notifier(refs),
  })
}

/** The repo declaration (#43) picks the connector; a contradicting env fails fast at start. */
const strictBacklog = (config: AppConfig, tokens: GitHubSource) =>
  strict(routedBacklogApi(config, undefined, tokens))

/** A strict read API per tracker, for the repositories resolved to it. */
function trackerApis(config: AppConfig, tokens: GitHubSource) {
  const apis = new Map<string, BacklogApi>()
  return ({ id, teamKey }: BacklogTracker): BacklogApi => {
    const key = JSON.stringify([id, teamKey])
    const linear = { ...config.linear, teamKey }
    const api =
      apis.get(key) ?? strictBacklog({ ...config, tracker: id, linear, channels: [] }, tokens)
    apis.set(key, api)
    return api
  }
}

/** Process start: a `running` queue item has no live owner, so it is requeued (in place). */
async function openConnectors({ state, queue }: StoragePorts['connectors']): Promise<Connectors> {
  await queue.recoverRunning()
  return { state, queue }
}

const removeContainer = (id: string) => new NodeDockerRuntime().remove(id)

/** The channel gate reads the stored bindings; recovery of external writes runs before the skill commands start. */
async function bootCommands(
  commands: Parameters<typeof startCommands>[0] & { githubTokens: GitHubSource },
  runtime: Parameters<typeof startCommands>[1],
  { handoff, continuation }: Pick<ComposeOptions, 'handoff' | 'continuation'>,
) {
  const { config, githubTokens, ports } = commands
  await seedBindings(ports.config, config.channels)
  // Serverless runs no container here, and with a runner only the runner owns them.
  if (!handoff && !continuation)
    await endCrashedSandboxes(ports.execution.threadSandboxes, removeContainer)
  const connectors = async () =>
    writeConnectorsFromEnv(process.env, fetch, await appTokensFor(config, githubTokens))
  let connectorFor = await connectors()
  await bootOperations({
    integrity: commands.ports.integrity,
    notices: commands.ports.collaboration.reads,
    connectorFor: type => connectorFor(type),
    refresh: async () => void (connectorFor = await connectors()),
    logger: commands.logger,
  })
  return startCommands(commands, runtime)
}

const TRACKER_NAMES: Record<TrackerId, string> = { github: 'GitHub', linear: 'Linear' }

/** Each channel's repositories and their threads, plus the App check. */
function repositoryDeps(config: AppConfig, ports: StoragePorts, tokens: GitHubSource) {
  return {
    repositories: {
      ofChannel: repositoriesReader(config, ports.config),
      threads: ports.collaboration.threadSettings,
    },
    repositoryAccess: githubAccessNotice(config, tokens),
  }
}

const threadTrackers = (ports: StoragePorts, chat: Chat) =>
  trackerRouting(
    ports,
    () => chat.publisher,
    ({ channelId, threadTs }, repo, tracker) => {
      const text = presentTrackerSaved(repo, TRACKER_NAMES[tracker])
      return chat.publisher.publishInThread({ channelId, threadTs, text })
    },
  )
/** A sandbox configuration the runs would refuse seeds nothing. */
function sandboxConfig(env?: NodeJS.ProcessEnv) {
  try {
    return loadSandboxConfig(env)
  } catch {
    return undefined
  }
}

/** What a start writes from the environment, one at a time; what the console saved stays (ADR-018). */
function* seeds(
  { providers, connectors, anthropic, piImage }: AppConfig,
  store: StoragePorts['config'],
  { seedEnvironments = true, env }: Pick<ComposeOptions, 'seedEnvironments' | 'env'>,
) {
  if (providers) yield store.seedProviderSettings(providers)
  for (const definition of connectors ?? []) yield store.seedConnector(definition)
  if (piImage) yield seedPi(store, piImage)
  // Without the environment's provider there is no model to name.
  const sandbox = seedEnvironments && anthropic && sandboxConfig(env)
  if (sandbox) yield store.applyEnvironmentSeed(environmentSeed(sandbox, anthropic.model))
}

const threadSandboxes = (
  { execution, collaboration }: StoragePorts,
  { sandboxBusy: busy }: Pick<ComposeOptions, 'sandboxBusy'>,
  { managed }: Pick<ReturnType<typeof wireJobControl>, 'managed'>,
): ThreadSandboxes => ({
  store: execution.threadSandboxes,
  ...(busy && { busy }),
  async capture(thread, { sandboxId, commit, repo }) {
    if (repo) return managed().captureChanges(sandboxId, { thread, commit, repo })
    const settings = await collaboration.threadSettings.getThreadSettings(thread)
    await managed().captureChanges(sandboxId, {
      thread,
      commit,
      repo: (settings.repoLocked && settings.repo) || '',
    })
  },
})

/** The pipeline's stores and wiring, over whichever chat clients are running. */
async function pipelineParts(
  config: AppConfig,
  logger: Logger,
  chat: Chat,
  o: CheckoutOptions &
    Pick<ComposeOptions, 'storage' | 'connectorKey' | 'seedEnvironments' | 'sandboxBusy'>,
) {
  const picked = o.storage()
  const { ports, dataDir } = picked instanceof Promise ? await picked : picked
  for (const write of seeds(config, ports.config, o)) await write
  const modelSettings = modelSettingsFor(ports, config)
  const key = providerKey.bind(undefined, config, o.secrets)
  const coordinator = coordinatorFor(ports, { logger, key }, modelSettings)
  const connectors = await openConnectors(ports.connectors)
  const refs: Refs = {}
  const trackers = threadTrackers(ports, chat)
  const stores = { ports, trackers, dataDir }
  const connectorTools = connectorToolsFor(
    config,
    ports,
    connectorKeys(o.secrets, o.connectorKey ?? (ref => process.env[ref])),
    logger,
  )
  const options = { ...o, connectors: connectorTools.sandbox }
  const wiring = jobWiring({ config, logger }, stores, () => chat.publisher, options)
  const { runtimeFor, declaration, ...jobControl } = wiring.jobControl
  const strictApi = strictBacklog(config, o.githubTokens)
  const apiFor = trackerApis(config, o.githubTokens)
  const backlogDeps = { strictApi, apiFor, connectors, refs, trackerOf: trackerFor(config) }
  const pilot = await pilotState(ports, config, logger)
  const base = await mentionBase(ports, config, logger, { connectors, ...pilot })
  const repositories = repositoryDeps(config, ports, o.githubTokens)
  const sandboxes = threadSandboxes(ports, o, jobControl)
  const mentionDeps = { ...base, modelSettings, ...repositories, connectorTools, sandboxes }
  return {
    coordinator,
    connectors,
    refs,
    stores,
    wiring,
    jobControl,
    runtimeFor,
    strictApi,
    backlogDeps,
    pilot,
    mentionDeps,
    connectorTools,
    trackerOf: backlogTrackers(config, trackers, declaration),
  }
}

/** Stops the run serving the message's thread (the mention's own job when none is tracked). */
function stopThread({ mentionDeps, jobControl }: Pick<Parts, 'mentionDeps' | 'jobControl'>) {
  return async (m: ChannelMessage): Promise<void> => {
    const { teamId, channelId } = m
    const jobId =
      mentionDeps.runs.activeJobId(channelId, replyThreadTs(m), teamId) ??
      JSON.stringify([teamId, channelId, m.eventId])
    await jobControl.provider.stop(jobId, channelId)
  }
}

function canStopThread({ mentionDeps }: Pick<Parts, 'mentionDeps'>) {
  const { config, allowlist } = mentionDeps
  return async (message: ChannelMessage) =>
    !message.retryRefusal &&
    (await mayHaveSandbox(mentionDeps, { ...message, threadTs: replyThreadTs(message) })) &&
    isCommandAuthorized(message.userId, config.commandAllowlist) &&
    (await authorize(allowlist, message.channelId, message.userId).catch(() => false))
}

type Parts = Awaited<ReturnType<typeof pipelineParts>>

/** Asked for each event: an install without an App has no access check at all. */
async function checkedDeps(deps: Parts['mentionDeps'], source: GitHubSource) {
  const { repositoryAccess, ...unchecked } = deps
  return (await appTokensFor(deps.config, source)) ? { ...unchecked, repositoryAccess } : unchecked
}

type CheckoutOptions = SandboxOptions &
  Pick<ComposeOptions, 'checkout'> & {
    githubTokens: GitHubSource
  }

export type Dispatch = SlackTransportDeps['process']
export type ClientHooks = ReturnType<typeof slackHooks>

export interface ComposeOptions extends SandboxOptions {
  /** A runtime override, as for {@link startCommands}; a function also gets the default runtime. */
  runtime?: SkillRuntime | ((channelId: string, base: SkillRuntime) => SkillRuntime)
  /**
   * The storage to compose over. A function, so SQLite stays synchronous on the host's boot path and
   * the serverless bundle never imports the SQLite adapter.
   */
  storage: () => Selected | Promise<Selected>
  /** Trusted personal-provider admission, absent by default. */
  personalControl?: PersonalControl
  /** Whether a run of the thread goes on in another invocation (serverless). */
  sandboxBusy?: ThreadSandboxes['busy']
  /** Connector recovery timer: a long-lived host only. Default true. */
  recovery?: boolean
  /** Default true. The runner passes false: its `SANDBOX_PROVIDER` is not the stack's (ADR-019). */
  seedEnvironments?: boolean
  /** The bound repository's revision and skills; default: the local git checkout (the host). */
  checkout?: (repo: string) => ReturnType<typeof checkoutSkills>
  /** Shared with the platform-specific checkout when it needs repository grants. */
  githubTokens?: GitHubSource
  /** Reads a Connector key by its env name; default `process.env`. */
  connectorKey?: (ref: string) => string | undefined
  /** Queues a held request for its own invocation (serverless); default: it runs in this process. */
  rerun?: (request: ChannelMessage) => Promise<void>
  /** Called once the pipeline exists and before boot: the host builds its chat clients here. */
  attach?: (core: { ports: StoragePorts; dispatch: Dispatch; hooks: ClientHooks }) => void
}

/** Thread `resume` and continuation: only Managed Agents runs outlive an invocation. */
function resumeCore(
  { managed }: Pick<Parts['jobControl'], 'managed'>,
  memory: ReturnType<typeof memoryProposals>,
): ResumeCore {
  return {
    resume: (_channelId, request) => managed().resumeJob(request),
    interrupt: (_channelId, sessionId) => managed().interruptSession(sessionId),
    proposeMemory: m => {
      const source = { channelId: m.channelId, threadTs: replyThreadTs(m), authorId: m.userId }
      return m.userId ? memory.propose.bind(memory, source) : undefined
    },
  }
}

async function personalPassive(event: ChannelMessage, personal?: PersonalControl) {
  return (
    !!parsePersonalCommand(event.text) ||
    (await personal?.channelEnabled(event.teamId, event.channelId).catch(() => true))
  )
}

function routeOptions(chat: Chat, o: ComposeOptions) {
  return { publisher: chat.publisher, ...(o.personalControl && { personal: o.personalControl }) }
}

function withSlackRouting(
  normal: Dispatch,
  { coordinator, mentionDeps }: Pick<Parts, 'coordinator' | 'mentionDeps'>,
  routeSlackMessage: ClientHooks['routeSlackMessage'],
  { publisher, personal }: { publisher: ConversationPublisher; personal?: PersonalControl },
): Dispatch {
  return async (event, acknowledge, routed) => {
    const route =
      routed ?? (event.addressed === undefined ? undefined : await routeSlackMessage(event))
    if (route?.kind === 'ignore') return
    if (route?.kind === 'passive' && (await personalPassive(event, personal))) return
    if (route?.kind !== 'passive') return normal(event, acknowledge)
    const { anthropic, answerModel } = coordinator(event, replyThreadTs(event))
    return handlePassiveReply(
      { ...mentionDeps, anthropic, answerModel, publisher },
      event,
      route.signal,
    )
  }
}

const overridden = (
  runtime: ComposeOptions['runtime'],
  runtimeFor: Parts['runtimeFor'],
): RuntimeOption =>
  typeof runtime === 'function'
    ? (channelId, repo) => runtime(channelId, runtimeFor(channelId, repo))
    : (runtime ?? runtimeFor)

/** Runs a held request in this process, without waiting for it. */
const runHere = (dispatch: () => Dispatch, logger: Logger) => (request: ChannelMessage) =>
  void dispatch()(request, async () => {}).catch((err: unknown) =>
    logger.error({ err, eventId: request.eventId }, 'held request failed'),
  )

/** Runs a conversation another process planned (the runner), to its end. */
const converseWith =
  ({ wiring, stores: { ports }, mentionDeps }: Parts, chat: Chat) =>
  async (run: ConversationRun) => {
    const { logger, sandboxes } = mentionDeps
    const threads = ports.collaboration.threadSettings
    // Earlier queued turns may have finished since the worker handed this request over.
    let context: string | undefined
    try {
      if (run.patch || (await sandboxes.store.get(jobKey(run.thread)))?.pendingPatch) {
        const { channelId, threadTs } = run.thread
        if (!run.userId || !(await authorize(mentionDeps.allowlist, channelId, run.userId)))
          return chat.publisher.publishInThread({
            channelId,
            threadTs,
            text: presentUnauthorized(),
          })
      }
      context = await threadContext(mentionDeps, run)
    } catch {
      const { channelId, threadTs } = run.thread
      const text = presentSessionOpenFailed('the sandbox is unavailable')
      return chat.publisher.publishInThread({ channelId, threadTs, text })
    }
    const sandbox = wiring.sandbox({ progress: chat.progress })
    return runConversation({ sandbox, threads, sandboxes, logger }, { ...run, context })
  }

const threadControls = (parts: Parts, chat: Chat) => ({
  stop: stopThread(parts),
  canStop: canStopThread(parts),
  converse: converseWith(parts, chat),
  providerOf: parts.jobControl.providerOf,
  sandboxes: parts.mentionDeps.sandboxes,
  // No approved personal provider deployment is configured for the shared runner.
  personalSubscriptions: composePersonalSubscriptions(parts.stores.ports.collaboration),
})

/**
 * The shared wiring of host and worker: the pipeline over whichever chat clients `chat` routes to,
 * booted (recovery of external writes, skill commands) before it returns.
 */
function personalRouteFor(parts: Parts, chat: Chat, config: AppConfig, control?: PersonalControl) {
  const { ports } = parts.stores
  const personal = control && {
    ...control,
    stores: ports.collaboration,
    repositories: repositoriesReader(config, ports.config),
  }
  const deps = {
    ...(personal && { personal }),
    integrity: ports.integrity,
    publisher: chat.publisher,
    known: parts.mentionDeps.channels.isKnown,
  }
  return (event: ChannelMessage, acknowledge: () => Promise<void> | void) =>
    routePersonalMessage(deps, event, acknowledge)
}

export async function compose(config: AppConfig, logger: Logger, chat: Chat, o: ComposeOptions) {
  const githubTokens = o.githubTokens ?? githubTokensFor(config)
  const parts = await pipelineParts(config, logger, chat, { ...o, githubTokens })
  const { coordinator, refs, stores, wiring, jobControl, runtimeFor } = parts
  const { backlogDeps, pilot, mentionDeps, connectorTools, trackerOf } = parts
  const ask: RepositoryDeps['ask'] = async q => void (await hooks.questionActions.raise(q))
  const { promise: ready, resolve: resolveReady } = deferred<Started>()
  const personalRoute = personalRouteFor(parts, chat, config, o.personalControl)
  const normal: Dispatch = async (event, acknowledge) => {
    if (await personalRoute(event, acknowledge)) return
    const scope = runScope(coordinator, wiring.sandbox, () => chat.progress)
    const started = await ready
    return handleMention(
      {
        ...(await checkedDeps(mentionDeps, githubTokens)),
        ...scope(event),
        scope,
        memory,
        backlog: backlogFor(backlogDeps, event, chat.publisher),
        publisher: chat.publisher,
        lifecycle,
        repositories: { ...mentionDeps.repositories, ask, trackerOf },
        confirmUnlink: ask,
        ...jobControl,
        ...started,
        ...(started.commandsFor && { commands: started.commandsFor(event.channelId) }),
      },
      event,
      acknowledge,
    )
  }
  const rerun = o.rerun ?? runHere(() => dispatch, logger)
  const clicks = { ...jobControl, rerun, awaitClose: o.continuation !== undefined }
  const hooks = slackHooks(stores, mentionDeps, clicks, () => chat.publisher)
  const dispatch = withSlackRouting(normal, parts, hooks.routeSlackMessage, routeOptions(chat, o))
  const { ports } = stores
  const lifecycle = lifecycleDeps(ports.integrity, () => hooks.questionActions, jobControl.provider)
  // Clients attach before the memory store is built and boot awaits storage: the host's start order.
  o.attach?.({ ports, dispatch, hooks })
  const memory = memoryProposals(ports, chat.publisher)
  const commands = { config, ...stores, publisher: chat.publisher, logger, githubTokens, ...pilot }
  resolveReady(await bootCommands(commands, overridden(o.runtime, runtimeFor), o))
  refs.publisher = chat.publisher
  await connectorTools.enableAll()
  if (o.recovery !== false) recover(parts)
  const resume = resumeCore(jobControl, memory)
  const tune = tuneApplier(config, ports, chat.publisher)
  const core = { ports, dispatch, hooks, runtimeFor, jobControl, resume, tune }
  return { ...core, ...threadControls(parts, chat) }
}
