import { randomUUID } from 'node:crypto'
import type { MemoryProposals, ProposeMemory } from '@learnn/execution'
import type { AppConfig, Logger, PatchRepository } from '@learnn/shared'
import type { RunTracker } from '@learnn/execution'
import type {
  ConnectorStateStore,
  BacklogApi,
  InstallationTokenUse,
  RepoRef,
  WorkQueue,
} from '@learnn/connectors'
import {
  ingestThreadMessage,
  authorize,
  isAdmin,
  isOnlyRepositoryName,
  repositoryQuestion,
  trackerOf,
  isModelInput,
  isThreadControl,
  parseSkillCommand,
  presentAnswer,
  presentBudgetBlock,
  presentError,
  presentSandboxNeeded,
  presentMixed,
  presentModelRefused,
  presentRepositorySelected,
  presentRepositorySetup,
  presentIdleSandboxStopped,
  presentSessionNotReady,
  presentSessionOpenFailed,
  presentStartRefused,
  presentBacklogRepositoryQuestion,
  presentClarification,
  parseThreadCommand,
  parseRestoreCommand,
  parseLifecycleCommand,
  parseSettingsCommand,
  isCommandAuthorized,
  issueLink,
  unlinkQuestion,
  parseAccountCommand,
  isTuneCommand,
  issueTuneLink,
  presentTuneIssued,
  presentLinkDisabled,
  presentLinkIssued,
  presentLinked,
  presentNotLinked,
  type AccountCommand,
  type LifecycleCommand,
  presentStopConfirmed,
  presentAlreadyStopped,
  presentJobClosed,
  presentResumeConfirmed,
  presentResumeStillBlocked,
  presentNothingToResume,
  presentUnauthorizedCommand,
  presentRefusalsClosed,
  presentNoUnconfirmedRefusal,
  presentCloseRefusalUsage,
  presentAttachmentsIgnored,
  presentAlreadyActedOn,
  presentInputQueued,
  presentSkillList,
  presentSkillUnavailable,
  presentUnauthorized,
  presentUncertainOperations,
  type UncertainOperationView,
  type AllowlistStore,
  type BindingReader,
  type InputStore,
  type PendingInputs,
  type ThreadCommand,
  type BudgetView,
} from '@learnn/collaboration'
import { revokeRun, type RunCapabilityStore, type SandboxProvider } from '@learnn/execution'
import type { SandboxConversationDeps } from './sandbox-conversation.js'
import {
  runConversation,
  type ConversationDeps,
  type ConversationRun,
  type SandboxPlanner,
} from './sandbox-start.js'
import { applySettingsCommand, type ModelSettingsDeps } from './settings-command.js'
import { triageMention, isDeterministicCommand, type TriageOutcome } from './triage/index.js'
import {
  readBacklogAnswer,
  isBacklogQuestion,
  parseBacklogQuery,
  type BacklogQuery,
} from './backlog.js'
import {
  handleSkillCommand,
  postStatus,
  type SkillCommandContext,
  type SkillCommandDeps,
  type SkillRunInvocation,
} from './skills/dispatch.js'
import { refinementTarget } from './skills/refinement.js'
import {
  BudgetRefusal,
  decidePassiveReply,
  generateReply,
  type ModelClient,
  type AnswerTools,
} from './coordinator.js'
import type { ThreadRuns } from './next-run-input.js'
import type { SandboxQueue } from './sandbox-queue.js'
import { buildThreadContext } from './thread-context.js'
import { currentState, stopIdleSandbox, type ThreadSandboxes } from './thread-sandbox.js'
import type { PilotActivity } from './metrics/activity.js'
import type { SessionTimings } from './metrics/latency.js'
import { canStartRun, type RunIssuer } from './sandbox-run.js'
import { queueKey } from './next-run-input.js'
import {
  stopJob,
  resumeJob,
  startingRun,
  serializeCommand,
  serializeReply,
  withManualStop,
  type JobState,
  type StartingRun,
} from './stop-resume.js'
import { runLifecycleCommand, type JobCommand, type LifecycleDeps } from './lifecycle.js'
import { jobKey } from './job-key.js'
import { suggestRepository } from './repository-proposal.js'
import {
  hasRepository,
  mayHaveSandbox,
  restoreRepository,
  selectRepository,
  workRepository,
  type BacklogTracker,
  type RepositoryDeps,
  type WorkRepository,
} from './thread-repository.js'
import type { ModelChoice } from './model-settings.js'
import {
  isNote,
  type ChannelChange,
  type ChannelMessage,
  type ConversationPublisher,
  type MessageRoute,
  type ThreadKey,
  publishRefusal,
  UnsentRefusal,
  UnsentRepositoryNotice,
  replyThreadTs,
  untrusted,
  type IdentityLinkStore,
  type RaiseQuestion,
} from '@learnn/shared'

export type { LifecycleDeps }
export type { BacklogTracker, RepositoryDeps }

const UNLINK_TTL_MS = 10 * 60_000

/** The per-thread job store the pipeline reads/writes to apply `stop`/`resume`. */
export interface JobStore {
  get(key: string): JobState | null
  set(key: string, job: JobState): void
}

/** Tools of the Connectors enabled per channel (reads, and the writes the admin enabled), gathered only when an answer is generated. */
export interface ConnectorTools {
  /** `selected` is the thread's own selection; absent ⇒ the channel default. */
  enabledFor(channelId: string, selected?: readonly string[]): Promise<readonly string[]>
  /** Their enabled writes, as `<connector>.<tool>`. */
  writesFor(channelId: string, selected?: readonly string[]): Promise<readonly string[]>
  toolsFor(caller: {
    channelId: string
    threadTs: string
    userId: string
    /** Ledger run id of the turn: stable across redeliveries of the same event. */
    turnId: string
    /** The thread's own selection; absent ⇒ the channel default. */
    connectors?: readonly string[] | undefined
  }): Promise<AnswerTools & { uncertain(): readonly UncertainOperationView[] }>
}

export interface MentionPipelineDeps {
  config: AppConfig
  /** The channel gate: messages of any other channel are ignored. */
  channels: BindingReader
  connectorTools?: ConnectorTools
  /** Uncertain external writes, listed by `status`. */
  uncertainOperations?: SkillCommandDeps['uncertainOperations']
  allowlist: Pick<AllowlistStore, 'isAllowed' | 'isAdmin'>
  memory?: MemoryProposals
  inputs: InputStore
  /** Service-wide in-flight requests and their registered replies. */
  runs?: ThreadRuns
  /** Standalone queues from before replies referenced registered inputs. */
  pending?: PendingInputs
  anthropic: ModelClient
  /** Client for answers (thread > channel > org default); refused when the model is no longer allowed. */
  answerModel?: () => Promise<
    { ok: true; client: ModelClient } | Extract<ModelChoice, { ok: false }>
  >
  tracker?: RunTracker
  /** Per-event run scope (client, budget, sandbox): each delivered event, queued or not, is its own run. */
  scope?: (
    event: ChannelMessage,
  ) => Pick<MentionPipelineDeps, 'anthropic' | 'answerModel' | 'budget' | 'sandbox'>
  publisher: Pick<ConversationPublisher, 'publishInThread'>
  /** Read-only PM-tool connector used to ground backlog answers. */
  backlog: BacklogApi | ((query: BacklogQuery, tracker?: BacklogTracker) => BacklogApi)
  /** Allowed repositories per channel and the choice of each thread; absent ⇒ the bindings' own. */
  repositories?: RepositoryDeps
  /** Fresh repository access check. Resolves to a safe refusal reply when access is denied. */
  repositoryAccess?: (repo: RepoRef, use: InstallationTokenUse) => Promise<string | undefined>
  sandbox?: SandboxConversationDeps
  /** What the thread's next sandbox starts with; absent ⇒ the channel's configured provider. */
  planStart?: SandboxPlanner['plan']
  /** Hands a pi run to the runner (serverless), false when it cannot; absent ⇒ it runs here. */
  handOff?: (run: ConversationRun) => Promise<boolean>
  /** Stops the pi sandbox that waits on the runner (serverless); absent ⇒ it waits here. */
  stopOnRunner?: (thread: ThreadKey) => Promise<void>
  /** The sandbox of each thread, kept between its runs; absent ⇒ each run gets a new one. */
  sandboxes?: ThreadSandboxes
  patches?: PatchRepository
  /** Pilot KPI producers; absent means nothing is measured. */
  timings?: SessionTimings
  activity?: PilotActivity
  /** Shared across the service: caps concurrent sandbox runs. */
  sandboxQueue?: SandboxQueue
  /** Resolves once the acknowledgement reaction is visible; set per delivery by handleMention. */
  reaction?: Promise<void>
  logger: Logger
  /** Budget view for `status` (read-only). */
  budget?: () => BudgetView | Promise<BudgetView>
  /** Connector state + queue read model: `status` reports it and blocks skills on revoked connectors. */
  connectors?: { state: ConnectorStateStore; queue: WorkQueue }
  /** Deterministic `run`/`skills`/`status` handling; absent ⇒ status answered, skills/run get a none-available notice. */
  commands?: Omit<SkillCommandDeps, 'inputs' | 'publisher' | 'botName' | 'logger'>
  /** Execution capability store; a `stop` revokes the active run through it. */
  execution?: RunIssuer
  /** Per-thread job state the `stop`/`resume` dispatch reads and writes. */
  jobs?: JobStore
  /** Chat user ↔ Google account links; absent ⇒ `link` says linking is disabled. */
  identityLinks?: IdentityLinkStore
  /** Raises the `unlink` confirmation question; absent ⇒ `unlink` says linking is disabled. */
  confirmUnlink?: (question: RaiseQuestion) => Promise<void>
  /** user ids allowed to run thread commands (authorization is by id). */
  commandAllowlist?: readonly string[]
  /** Sandbox provider; a `stop` stops the job's run through it after revoking. */
  provider?: { stop: (jobId: string, channelId: string) => ReturnType<SandboxProvider['stop']> }
  /** Verified save + close button for `redo`/`close`/`reopen`; absent ⇒ those commands report an error. */
  lifecycle?: LifecycleDeps
  /** `model` / `effort` thread commands; absent ⇒ they are ordinary text. */
  modelSettings?: ModelSettingsDeps
}

/** Map a `stopJob` outcome to its thread confirmation text. */
function stopReply(
  outcome: Awaited<ReturnType<typeof stopJob>>['outcome'],
  botName: string,
): string {
  switch (outcome) {
    case 'stopped':
      return presentStopConfirmed()
    case 'already_stopped':
      return presentAlreadyStopped()
    case 'job_closed':
      return presentJobClosed()
    case 'revoke_failed':
      // Fail-closed: the stop was not acknowledged, so report an error, no state change.
      return presentError(botName)
  }
}

/** Map a `resumeJob` outcome to its thread confirmation text. */
function resumeReply(outcome: ReturnType<typeof resumeJob>['outcome']): string {
  switch (outcome) {
    case 'resumed':
      return presentResumeConfirmed()
    case 'resumed_still_blocked':
      return presentResumeStillBlocked()
    case 'nothing_to_resume':
      return presentNothingToResume()
  }
}

/** The channel has already deduplicated the raw command. Never add it to model history. */
async function dispatchThreadCommand(
  deps: MentionPipelineDeps,
  event: ChannelMessage,
  command: ThreadCommand,
  threadTs: string,
): Promise<void> {
  const { jobs, execution } = deps
  const publish = (text: string): Promise<void> =>
    deps.publisher.publishInThread({ channelId: event.channelId, threadTs, text })

  if (!jobs || !execution) return publish(presentError(deps.config.channel.botName))

  const key = jobKey({ ...event, threadTs })
  const post = (text: string) => serializeReply(jobs, key, () => publish(text))
  const thread = { teamId: event.teamId, channelId: event.channelId, threadTs }
  const ctx: CommandCtx = { jobs, execution, key, thread, channelId: event.channelId, post }
  const reply = await serializeCommand(jobs, key, async () => {
    if (command === 'stop' && (await stopIdle(deps, ctx))) return presentIdleSandboxStopped()
    const job = jobs.get(key)
    return command === 'stop' ? applyStop(deps, ctx, job) : applyResume(ctx, job)
  })
  await post(reply)
}

/** Deterministic `redo`/`close`/`reopen`; the new `redo` run starts outside the command lock. */
async function dispatchLifecycle(
  deps: MentionPipelineDeps,
  event: ChannelMessage,
  command: JobCommand,
  threadTs: string,
): Promise<void> {
  const { jobs, execution, lifecycle } = deps
  const publish = (text: string): Promise<void> =>
    deps.publisher.publishInThread({ channelId: event.channelId, threadTs, text })
  if (!jobs || !execution || !lifecycle || (command.kind === 'redo' && !deps.sandbox))
    return publish(presentError(deps.config.channel.botName))
  const key = jobKey({ ...event, threadTs })
  const post = (text: string) => serializeReply(jobs, key, () => publish(text))
  const thread = { teamId: event.teamId, channelId: event.channelId, threadTs }
  const ctx: CommandCtx = { jobs, execution, key, thread, channelId: event.channelId, post }
  const stop = async (job: JobState): Promise<boolean> => {
    await applyStop(deps, ctx, job)
    const current = jobs.get(key)
    return current !== null && current.activeRunId === null && !current.stopPending
  }
  const { reply, startRun } = await serializeCommand(jobs, key, async () => {
    // The runner or an earlier invocation held the job: only its idle sandbox is left to end.
    if (command.kind !== 'reopen' && !jobs.get(key) && (await stopIdle(deps, ctx)))
      return { reply: presentIdleSandboxStopped(), startRun: command.kind === 'redo' }
    return runLifecycleCommand({ jobs, lifecycle, stop }, command, {
      ...thread,
      requesterId: event.userId,
    })
  })
  if (reply !== undefined) await post(reply)
  if (!startRun || command.kind !== 'redo') return
  // A redo starts over: not on what the last run left.
  await stopIdle(deps, ctx)
  await startRedoRun(deps, event, command.input)
}

/** The redo run starts outside the command lock; the job stays `runPending` until it registers or fails. */
async function startRedoRun(
  deps: MentionPipelineDeps,
  event: ChannelMessage,
  prompt: string,
): Promise<void> {
  const { jobs, sandbox } = deps
  if (!jobs || !sandbox) return
  const threadTs = replyThreadTs(event)
  try {
    await runSandbox(
      { ...deps, sandbox },
      event,
      { prompt, proposeMemory: await memoryFor(deps, event, threadTs) },
      deps.reaction ?? Promise.resolve(),
    )
  } finally {
    const key = jobKey({ ...event, threadTs })
    const current = jobs.get(key)
    if (current?.runPending) jobs.set(key, { ...current, runPending: false })
  }
}

interface CommandCtx {
  jobs: JobStore
  execution: RunCapabilityStore
  key: string
  thread: ThreadKey
  channelId: string
  post: (text: string) => Promise<void>
}

/** Ends the sandbox that waits for the thread's next run; false when a run is active or none waits. */
async function stopIdle(
  { sandboxes, provider, stopOnRunner }: MentionPipelineDeps,
  { jobs, key, thread }: Pick<CommandCtx, 'jobs' | 'key' | 'thread'>,
): Promise<boolean> {
  if (!sandboxes || jobs.get(key)?.activeRunId || startingRun(jobs, key)) return false
  const stop = async (sandboxId: string) =>
    stopOnRunner ? stopOnRunner(thread) : provider?.stop(sandboxId, thread.channelId)
  return stopIdleSandbox({ sandboxes, stop }, thread)
}

/** Apply the block to the latest state of the same run, preserving concurrent updates. */
function recordStop(ctx: CommandCtx, job: JobState, pending: boolean): boolean {
  const current = ctx.jobs.get(ctx.key)
  if (
    current?.status !== 'open' ||
    current.jobId !== job.jobId ||
    current.activeRunId !== job.activeRunId
  ) {
    return false
  }
  ctx.jobs.set(ctx.key, withManualStop(current, pending))
  return true
}

function stopBeforeOpen({ jobs, key }: CommandCtx): string {
  const job = jobs.get(key) ?? { blocks: [], queuedInputs: [] }
  jobs.set(key, withManualStop({ ...job, status: 'open', activeRunId: null }, false))
  return presentStopConfirmed()
}

function stopDuringStart(
  deps: MentionPipelineDeps,
  ctx: CommandCtx,
  starting: StartingRun,
): string {
  const { jobs, key, post } = ctx
  if (starting.cancelDiscovery) {
    starting.cancelDiscovery()
    return stopBeforeOpen(ctx)
  }
  starting.stop = async started => {
    const reply = await serializeCommand(jobs, key, () => {
      if (!started) return stopBeforeOpen(ctx)
      if (jobs.get(key)?.activeRunId !== started.activeRunId) return undefined
      return applyStop(deps, ctx, started)
    })
    if (reply) await post(reply)
  }
  return 'Stop requested. Waiting for the session to open and close.'
}

async function applyStop(
  deps: MentionPipelineDeps,
  ctx: CommandCtx,
  job: JobState | null,
): Promise<string> {
  const { jobs, execution, key } = ctx
  const starting = startingRun(jobs, key)
  if (starting) return stopDuringStart(deps, ctx, starting)
  if (job === null) return presentJobClosed()
  const botName = deps.config.channel.botName
  const result = await stopJob(job, { revoke: runId => revokeRun(runId, execution) })
  if (result.outcome !== 'stopped') return stopReply(result.outcome, botName)
  if (job.activeRunId !== null && job.jobId !== undefined) {
    if (!recordStop(ctx, job, true)) return presentError(botName)
    try {
      if (!deps.provider) throw new Error('Missing sandbox provider')
      await deps.provider.stop(job.jobId, ctx.channelId)
    } catch (error) {
      deps.logger.error(
        { event: 'sandbox.stop.failed', jobId: job.jobId, err: error },
        'stop failed',
      )
      return 'The session may still be running. Retry `stop` before resuming.'
    }
  }
  return recordStop(ctx, job, false) ? presentStopConfirmed() : presentError(botName)
}

function applyResume({ jobs, key }: CommandCtx, job: JobState | null): string {
  const starting = startingRun(jobs, key)
  if (starting?.stop) {
    delete starting.stop
    return job?.blocks.length ? presentResumeStillBlocked() : presentResumeConfirmed()
  }
  if (job === null) return presentNothingToResume()
  if (job.stopPending) return 'Stop is pending. Retry `stop` before resuming.'
  const result = resumeJob(job)
  jobs.set(key, result.job)
  return resumeReply(result.outcome)
}

/** Parse the bound channel's `owner/name` repo string into a connector ref. */
export function parseRepo(repo: string): RepoRef {
  const slash = repo.indexOf('/')
  if (slash < 0) return { owner: repo, name: '' }
  return { owner: repo.slice(0, slash), name: repo.slice(slash + 1) }
}

const teamKeyOf = (deps: MentionPipelineDeps, channelId: string) =>
  trackerOf(deps.config, channelId) === 'linear' ? deps.config.linear?.teamKey : undefined

/**
 * A backlog question is routed deterministically to the PM-tool connector (no
 * model call); a write part is declined and the read-only portion answered.
 */
async function backlogReply(
  deps: MentionPipelineDeps,
  channelId: string,
  { repo, tracker }: { repo: string; tracker: BacklogTracker | undefined },
  prompt: string,
) {
  const query = parseBacklogQuery(prompt, tracker ? tracker.teamKey : teamKeyOf(deps, channelId))
  return readBacklogAnswer(
    {
      backlog: typeof deps.backlog === 'function' ? deps.backlog(query, tracker) : deps.backlog,
      repo: parseRepo(repo),
      botName: deps.config.channel.botName,
      logger: deps.logger,
    },
    query,
  )
}

/** Most recent prior inputs of a conversation included as context (bounds prompt growth). */
export const CONTEXT_LIMIT = 10

/** The conversation a mention belongs to, and the live event (excluded from its own context). */
interface Conversation {
  teamId: string
  channelId: string
  threadTs: string
  eventId: string
  proposeMemory?: ProposeMemory | undefined
  /** Author of the live event. */
  authorId: string
  /** message ts of the live event: context only lists inputs sent before it. */
  eventTs: string
  /** Connectors enabled for the channel; unset for passive context. */
  connectors?: readonly string[]
  /** The thread's own Connector selection, read once per answer. */
  selected?: readonly string[] | undefined
}

/** message ts order (seconds, then microseconds) — lexical compare breaks on differing digit counts. */
const tsKey = (ts: string): [number, number] => {
  const [s = '0', u = '0'] = ts.split('.')
  return [Number(s), Number(u.padEnd(6, '0'))]
}
const sentBefore = (a: { eventTs?: string; eventId: string }, conv: Conversation): boolean => {
  const [as, au] = tsKey(a.eventTs ?? '0')
  const [bs, bu] = tsKey(conv.eventTs)
  return as !== bs ? as < bs : au !== bu ? au < bu : a.eventId < conv.eventId
}

/** Author tag shown to the model; untagged when the author is unknown (legacy rows). */
const tagged = (authorId: string | undefined, text: string): string =>
  authorId === undefined || authorId === '' ? text : `<@${authorId}>: ${text}`

function ignoredText(text: string): boolean {
  return isNote(text) || isThreadControl(text)
}

/** Apply the send-order cutoff before taking the most recent direct inputs. */
async function conversationHistory(deps: MentionPipelineDeps, conv: Conversation) {
  return (await precedingInputs(deps.inputs, conv))
    .filter(i => !i.passive && isModelInput(i.text))
    .slice(-CONTEXT_LIMIT)
    .map(i => tagged(i.authorId, i.text))
}

async function precedingInputs(inputs: InputStore, conv: Conversation) {
  const { teamId, channelId, threadTs, eventId } = conv
  const rows = await inputs.readConversation({
    teamId,
    channelId,
    threadTs,
    beforeEventId: eventId,
    limit: Number.MAX_SAFE_INTEGER,
    excludeRevoked: true,
    deliveredOnly: true,
  })
  return rows.filter(row => sentBefore(row, conv))
}

interface PassiveTurn {
  authorId: string
  text: string
}

export interface PassiveContext {
  current: PassiveTurn
  prior: PassiveTurn[]
}

function isPassiveText(text: string): boolean {
  return text.trim() !== '' && isModelInput(text) && parseLifecycleCommand(text) === null
}

async function passiveHistory(
  deps: Pick<MentionPipelineDeps, 'allowlist' | 'inputs'>,
  conv: Conversation,
  inputId: number,
): Promise<PassiveTurn[]> {
  const { teamId, channelId, threadTs, eventTs, eventId } = conv
  const history = deps.inputs.readDeliveredHistory({
    teamId,
    channelId,
    threadTs,
    before: { eventTs, eventId, inputId },
    pageSize: CONTEXT_LIMIT,
  })
  const prior: PassiveTurn[] = []
  for await (const row of history) {
    if (!row.authorId || !isPassiveText(row.text)) continue
    if (!(await authorize(deps.allowlist, conv.channelId, row.authorId))) continue
    prior.push({ authorId: row.authorId, text: row.text })
    if (prior.length === CONTEXT_LIMIT) break
  }
  return prior.reverse()
}

/** Claim a passive reply once, retaining it even if context is unavailable. */
export async function retainPassiveInput(
  deps: Pick<MentionPipelineDeps, 'allowlist' | 'inputs' | 'logger'>,
  event: ChannelMessage,
): Promise<PassiveContext | undefined> {
  const { teamId, channelId, eventId, userId: authorId, ts: eventTs, text } = event
  if (!authorId || !isPassiveText(text)) return undefined
  const conv = { teamId, channelId, threadTs: replyThreadTs(event), eventId, authorId, eventTs }
  try {
    if (!(await authorize(deps.allowlist, channelId, authorId))) return undefined
    const claim = await deps.inputs.register({ ...conv, text, messageTs: eventTs, passive: true })
    if (!claim.isNew) return undefined

    return { current: { authorId, text }, prior: await passiveHistory(deps, conv, claim.inputId) }
  } catch {
    deps.logger.warn({ event: 'passive.context.unavailable' }, 'passive context unavailable')
    return undefined
  }
}

/** The client for answers: the resolved model, or null when it was refused. */
async function answerClient(
  deps: Pick<MentionPipelineDeps, 'anthropic' | 'answerModel'>,
): Promise<ModelClient | null> {
  const chosen = await deps.answerModel?.()
  if (!chosen) return deps.anthropic
  return chosen.ok ? chosen.client : null
}

export async function handlePassiveReply(
  deps: Pick<
    MentionPipelineDeps,
    'allowlist' | 'inputs' | 'logger' | 'anthropic' | 'answerModel' | 'publisher'
  >,
  event: ChannelMessage,
  signal?: AbortSignal,
): Promise<void> {
  const context = await retainPassiveInput(deps, event)
  if (!context) return
  const client = await answerClient(deps)
  if (!client) return
  const reply = await decidePassiveReply(client, context, signal)
  if (!reply || signal?.aborted) return
  if (!(await allowed(deps, event)) || signal?.aborted) return
  await deps.publisher.publishInThread({
    channelId: event.channelId,
    threadTs: replyThreadTs(event),
    text: untrusted(reply),
  })
}

/** Text to post, and whether the model failed to produce an answer. */
interface Answer {
  text: string
  failed: boolean
}

/** Compose the answer for an answerable (or the answerable part of a mixed) request. */
async function answerText(
  deps: MentionPipelineDeps,
  conv: Conversation,
  prompt: string,
  history?: readonly string[],
): Promise<Answer> {
  const prior = history ?? (await conversationHistory(deps, conv))
  const request = prior.length
    ? `Earlier in this conversation (in send order):\n${prior.map(t => `- ${t}`).join('\n')}\n\nCurrent message:\n${tagged(conv.authorId, prompt)}`
    : prompt
  const { teamId, channelId, threadTs, eventId, authorId: userId } = conv
  const turnId = JSON.stringify([teamId, channelId, eventId])
  const tools = conv.connectors?.length
    ? await deps.connectorTools?.toolsFor({
        channelId,
        threadTs,
        userId,
        turnId,
        connectors: conv.selected,
      })
    : undefined
  const result = await generateWithNotice(deps, conv, request, tools)
  const notice = noticeOf(tools)
  const after = notice && `\n\n${notice}`
  if (!result.ok)
    return { text: `${presentError(deps.config.channel.botName)}${after}`, failed: true }
  // Connector results are external content: their markup must not go live in the chat client.
  return { text: (tools ? untrusted(result.text.trim()) : result.text) + after, failed: false }
}

/** An uncertain write is stated by code, after and outside the model's text. */
function noticeOf(tools: { uncertain(): readonly UncertainOperationView[] } | undefined): string {
  const ops = tools?.uncertain() ?? []
  return ops.length ? presentUncertainOperations(ops) : ''
}

/** A budget refusal after an uncertain write still tells the thread about it. */
async function generateWithNotice(
  deps: MentionPipelineDeps,
  { channelId, threadTs, proposeMemory }: Conversation,
  request: string,
  tools: Parameters<typeof generateReply>[3] & Parameters<typeof noticeOf>[0],
) {
  try {
    return await generateReply(deps.anthropic, request, proposeMemory, tools)
  } catch (error) {
    const text = noticeOf(tools)
    if (error instanceof BudgetRefusal && text)
      await deps.publisher.publishInThread({ channelId, threadTs, text })
    throw error
  }
}

/** Turn a triage outcome into the thread-reply text (null = post nothing). */
async function replyFor(
  deps: MentionPipelineDeps,
  outcome: Exclude<TriageOutcome, { kind: 'answer' }>,
  conv: Conversation,
  {
    prompt,
    chatOnly,
    history,
  }: { prompt: string; chatOnly: boolean; history: string[] | undefined },
): Promise<string | null> {
  const botName = deps.config.channel.botName
  switch (outcome.kind) {
    case 'bypass':
      return null // deterministic command: handled elsewhere, triage does not reply
    case 'clarify':
      return presentClarification(botName)
    case 'sandbox-needed':
      return chatOnly ? repositoryGuidance(outcome.backlog) : presentSandboxNeeded(outcome.deferred)
    case 'notice':
      return presentError(botName)
    case 'mixed': {
      const request = chatOnly ? chatOnlyPart(prompt, conv) : prompt
      const { text, failed } = await answerText(deps, conv, request, history)
      if (failed) return text
      return chatOnly
        ? `${presentAnswer(text)}\n\n${repositoryGuidance(outcome.backlog)}`
        : presentMixed(text, outcome.deferred)
    }
  }
}

function chatOnlyPart(prompt: string, { connectors }: Conversation): string {
  const missing = connectors?.length ? 'repository access' : 'repository access or tools'
  return `Answer only the parts that can be answered without ${missing}.\n\n${prompt}`
}

function repositoryGuidance(backlog?: true): string {
  return backlog ? presentBacklogRepositoryQuestion() : presentRepositorySetup()
}

function skillContext(deps: MentionPipelineDeps, work: WorkRepository) {
  return {
    repo: work.kind === 'ready' ? work.repo : '(no repository)',
    registered: true,
    ...(deps.pending && { pending: deps.pending }),
    ...(deps.jobs && { jobs: deps.jobs }),
    ...(deps.execution && { execution: deps.execution }),
  }
}

/** What `status` reads besides inputs and connectors. */
const statusDeps = ({ budget, uncertainOperations, sandboxes }: MentionPipelineDeps) => ({
  ...(sandboxes && { sandboxState: (key: string) => currentState(sandboxes, key) }),
  ...(budget && { budget }),
  ...(uncertainOperations && { uncertainOperations }),
})

/** Deterministic `run`/`skills`/`status` handling; true when handled (no triage). */
async function routeCommand(
  deps: MentionPipelineDeps,
  ctx: SkillCommandContext,
  prompt: string,
  claim: () => Promise<boolean>,
): Promise<boolean> {
  // A command without a sandbox is acted on when its reply is dispatched.
  const publisher: MentionPipelineDeps['publisher'] = {
    async publishInThread(reply) {
      if (await claim()) await deps.publisher.publishInThread(reply)
    },
  }
  if (deps.commands !== undefined) {
    return handleSkillCommand(
      {
        ...(deps.connectors ? { connectorState: deps.connectors.state } : {}),
        ...deps.commands,
        ...(deps.connectors ? { connectors: deps.connectors } : {}),
        timings: deps.timings,
        activity: deps.activity,
        inputs: deps.inputs,
        publisher,
        ...statusDeps(deps),
        botName: deps.config.channel.botName,
        logger: deps.logger,
      },
      ctx,
      prompt,
    )
  }
  const command = parseSkillCommand(prompt)
  if (command === null) return false
  // Unwired: no SkillSet/executor. status is answered; skills/run get a none-available notice.
  if (command.kind === 'status') {
    await postStatus(
      {
        inputs: deps.inputs,
        publisher,
        ...statusDeps(deps),
        ...(deps.connectors ? { connectors: deps.connectors } : {}),
      },
      ctx,
    )
  } else {
    const text =
      command.kind === 'list' ? presentSkillList([]) : presentSkillUnavailable(command.skill)
    await publisher.publishInThread({ channelId: ctx.channelId, threadTs: ctx.threadTs, text })
  }
  return true
}

function authorized(deps: MentionPipelineDeps, userId: string): boolean {
  return isCommandAuthorized(userId, deps.commandAllowlist ?? deps.config.commandAllowlist)
}

const denied = (deps: MentionPipelineDeps, userId: string, requiresAuth: boolean) =>
  requiresAuth && !authorized(deps, userId)

/** Applies a `model` / `effort` command and replies; nothing is registered or queued. */
async function dispatchSettings(
  deps: MentionPipelineDeps,
  input: ChannelMessage & { threadTs: string },
  { command, modelSettings }: NonNullable<ReturnType<typeof settingsRoute>>,
  onRegistered: (() => Promise<void> | void) | undefined,
): Promise<void> {
  await onRegistered?.()
  const text = await applySettingsCommand(modelSettings, input, command)
  return deps.publisher.publishInThread({
    channelId: input.channelId,
    threadTs: input.threadTs,
    text,
  })
}

async function dispatchControl(
  deps: MentionPipelineDeps,
  event: ChannelMessage,
  control: LifecycleCommand | { kind: ThreadCommand } | { kind: ConsoleCommand },
  threadTs: string,
): Promise<void> {
  if (isConsoleCommand(control)) return dispatchConsole[control.kind](deps, event, threadTs)
  // Closing needs no repository: a refusal outlives its channel's binding.
  if (control.kind === 'close-refusal') {
    return closeRefusals(deps, event, control.declaration, threadTs)
  }
  if (!(await mayHaveSandbox(deps, { ...event, threadTs }))) {
    return deps.publisher.publishInThread({
      channelId: event.channelId,
      threadTs,
      text: presentRepositorySetup(),
    })
  }
  if (isStopResume(control)) return dispatchThreadCommand(deps, event, control.kind, threadTs)
  if (control.kind === 'redo' && (await refusedRedo(deps, { ...event, threadTs }))) return
  return dispatchLifecycle(deps, event, control, threadTs)
}

/** A redo opens a new sandbox: its repository is checked first, and a refusal kept like a mention's. */
async function refusedRedo(
  deps: MentionPipelineDeps,
  input: ChannelMessage & { threadTs: string },
): Promise<boolean> {
  if (!deps.repositoryAccess || input.addressed === false) return false
  if (await deliverRepositoryNotice(deps, input)) return true
  const work = await workRepository(deps, input)
  const text = work.kind === 'ready' ? await accessNotice(deps, input)(work.repo) : work.text
  if (!text) return false
  await registerInput(deps, input)
  await refuseRepositoryAccess(deps, input, text)
  return true
}

/** Commands whose rest happens in the console. */
type ConsoleCommand = AccountCommand | 'tune'

const dispatchConsole = { link: dispatchLink, unlink: dispatchUnlink, tune: dispatchTune }

/** Needs channel access only: no allowlist of commands, no repository. */
async function dispatchLink(
  deps: MentionPipelineDeps,
  event: ChannelMessage,
  threadTs: string,
): Promise<void> {
  const { teamId, userId, channelId } = event
  const reply = (text: string) => deps.publisher.publishInThread({ channelId, threadTs, text })
  const { identityLinks: store } = deps
  const { link } = deps.config
  if (!store) return reply(presentLinkDisabled())
  try {
    const issued = await issueLink({ store, config: link }, { teamId, userId, channelId, threadTs })
    if (issued.kind === 'linked') return reply(presentLinked(issued.account.email))
    if (issued.kind === 'disabled' || !link) return reply(presentLinkDisabled())
    return reply(presentLinkIssued(issued.url, Math.round(link.ttlMs / 60_000)))
  } catch (error) {
    deps.logger.error({ event: 'link.failed', err: error }, 'link failed')
    return reply(presentError(deps.config.channel.botName))
  }
}

/** Needs channel access only, like `link`; the link opens Tune for this thread and requester. */
async function dispatchTune(
  deps: MentionPipelineDeps,
  event: ChannelMessage,
  threadTs: string,
): Promise<void> {
  const { teamId, userId, channelId } = event
  const reply = (text: string) => deps.publisher.publishInThread({ channelId, threadTs, text })
  const { identityLinks: store } = deps
  const { link } = deps.config
  if (!store) return reply(presentLinkDisabled())
  try {
    const who = { teamId, userId, channelId, threadTs }
    const url = await issueTuneLink({ store, config: link }, who)
    if (!url || !link) return reply(presentLinkDisabled())
    return reply(presentTuneIssued(url, Math.round(link.ttlMs / 60_000)))
  } catch (error) {
    deps.logger.error({ event: 'tune.failed', err: error }, 'tune failed')
    return reply(presentError(deps.config.channel.botName))
  }
}

/** The linked requester is asked to confirm; works without a signing key. */
async function dispatchUnlink(
  deps: MentionPipelineDeps,
  event: ChannelMessage,
  threadTs: string,
): Promise<void> {
  const { teamId, userId, channelId } = event
  const reply = (text: string) => deps.publisher.publishInThread({ channelId, threadTs, text })
  const { identityLinks: store, confirmUnlink } = deps
  if (!store || !confirmUnlink) return reply(presentLinkDisabled())
  try {
    const { generation, account } = await store.findByChatUser({ teamId, userId })
    if (!account) return reply(presentNotLinked())
    const ttlMs = deps.config.link?.ttlMs ?? UNLINK_TTL_MS
    const where = { teamId, userId, channelId, threadTs }
    return await confirmUnlink(unlinkQuestion(where, generation, account.email, Date.now() + ttlMs))
  } catch (error) {
    deps.logger.error({ event: 'unlink.failed', err: error }, 'unlink failed')
    return reply(presentError(deps.config.channel.botName))
  }
}

/** Only a channel admin settles uncertain refusals; the declaration is audited, nothing is resent. */
async function closeRefusals(
  deps: MentionPipelineDeps,
  event: ChannelMessage,
  declaration: string,
  threadTs: string,
): Promise<void> {
  if (!(await allowed(deps, event, isAdmin))) return refuseCommand(deps, event, threadTs)
  const { teamId, channelId, userId: operatorId } = event
  const reply = (text: string) => deps.publisher.publishInThread({ channelId, threadTs, text })
  if (!declaration) return reply(presentCloseRefusalUsage())
  const closed = await deps.inputs.closeUncertainRepositoryNotices(
    { teamId, channelId, threadTs },
    { operatorId, declaration },
  )
  return reply(closed.length ? presentRefusalsClosed(closed.length) : presentNoUnconfirmedRefusal())
}

const isConsoleCommand = (c: { kind: string }): c is { kind: ConsoleCommand } =>
  c.kind in dispatchConsole

const isStopResume = (c: { kind: string }): c is { kind: ThreadCommand } =>
  c.kind === 'stop' || c.kind === 'resume'

function settingsRoute(deps: MentionPipelineDeps, prompt: string) {
  const command = parseSettingsCommand(prompt)
  return deps.modelSettings && command ? { command, modelSettings: deps.modelSettings } : null
}

function inputRoute(
  deps: MentionPipelineDeps,
  event: ChannelMessage,
  threadTs: string,
  prompt: string,
) {
  const settings = settingsRoute(deps, prompt)
  // The channel allowlist already authorized the user; no input, triage or model call.
  if (settings) return { settings, requiresAuth: false }
  const thread = parseThreadCommand(prompt)
  const inConsole: ConsoleCommand | null = isTuneCommand(prompt)
    ? 'tune'
    : parseAccountCommand(prompt)
  if (inConsole) return { control: { kind: inConsole }, requiresAuth: false }
  const control = thread ? { kind: thread } : parseLifecycleCommand(prompt)
  const skill = parseSkillCommand(prompt)
  if (control || skill) {
    // `close refusal` needs a channel admin instead, checked at dispatch.
    const requiresAuth = control ? control.kind !== 'close-refusal' : skill?.kind === 'run'
    return { control, requiresAuth }
  }
  const queue = activeSandboxJob(deps, event, threadTs) ? deps.pending : undefined
  return { queue, requiresAuth: !!queue }
}

function activeSandboxJob(
  { jobs }: Pick<MentionPipelineDeps, 'jobs'>,
  event: ChannelMessage,
  threadTs: string,
): boolean {
  const key = jobKey({ ...event, threadTs })
  return !!jobs && (jobs.get(key)?.status === 'open' || !!startingRun(jobs, key))
}

type FollowRoutingDeps = Pick<
  MentionPipelineDeps,
  'config' | 'channels' | 'allowlist' | 'inputs' | 'runs' | 'jobs' | 'logger'
> & {
  followHours: number | 'off'
  repositories?: Pick<RepositoryDeps, 'ofChannel' | 'threads'>
}

const ignore = { kind: 'ignore' } as const
const normal = { kind: 'normal', authorized: true } as const

function sentAtMillis(ts: string): number {
  const [seconds, micros] = tsKey(ts)
  return seconds * 1000 + Math.floor(micros / 1000)
}

async function renewFollow(deps: FollowRoutingDeps, thread: ThreadKey, ts: string) {
  const sentAtMs = sentAtMillis(ts)
  if (deps.followHours === 'off' || !Number.isFinite(sentAtMs)) return
  try {
    if (!(await hasRepository(deps, thread.channelId))) return
    await deps.inputs.recordMention(thread, sentAtMs)
  } catch {
    deps.logger.warn({ event: 'thread.follow.unavailable' }, 'thread follow window unavailable')
  }
}

async function routePlainReply(
  deps: FollowRoutingDeps,
  event: ChannelMessage,
  thread: ThreadKey,
): Promise<MessageRoute> {
  const { runs } = deps
  const { teamId, channelId, threadTs } = thread
  if (threadTs === event.ts || !event.text.trim()) return ignore

  try {
    const bound = await mayHaveSandbox(deps, thread)
    if (bound && runs?.activeJobId(channelId, threadTs, teamId) !== undefined) return normal
    return await routeStoredReply(deps, event, thread, bound ? deps.followHours : 'off')
  } catch {
    deps.logger.warn({ event: 'thread.follow.unavailable' }, 'thread follow window unavailable')
    return ignore
  }
}

async function routeStoredReply(
  deps: FollowRoutingDeps,
  event: ChannelMessage,
  thread: ThreadKey,
  hours: FollowRoutingDeps['followHours'],
): Promise<MessageRoute> {
  const { inputs } = deps
  const passiveText = isPassiveText(event.text)
  // Keep legacy author eligibility when falling back to the job store.
  const legacy = hours === 'off' || !passiveText || activeSandboxJob(deps, event, thread.threadTs)
  if (legacy && (await inputs.hasAddressed({ ...thread, authorId: event.userId }))) return normal
  if (hours === 'off') return ignore

  const sentAtMs = sentAtMillis(event.ts)
  const durationMs = hours * 3_600_000
  if (
    !Number.isFinite(sentAtMs) ||
    !(await inputs.isFollowing(thread, Date.now(), durationMs)) ||
    !(await inputs.isFollowing(thread, sentAtMs, durationMs))
  )
    return ignore
  return passiveText ? { kind: 'passive' } : normal
}

/** Classify before the adapter starts feedback or run bookkeeping. */
export async function routeFollowingMessage(
  deps: FollowRoutingDeps,
  event: ChannelMessage,
): Promise<MessageRoute> {
  const { config } = deps
  const { teamId, channelId, userId, ts, text, addressed, retryRefusal } = event
  if (
    !userId ||
    userId === config.channel.botUserId ||
    isNote(text.trim()) ||
    !(await deps.channels.isKnown(channelId))
  )
    return ignore

  const authorized = !retryRefusal && (await allowed(deps, event))
  const thread = { teamId, channelId, threadTs: replyThreadTs(event) }
  if (addressed === false) return authorized ? routePlainReply(deps, event, thread) : ignore
  if (authorized && addressed === true) await renewFollow(deps, thread, ts)
  return { kind: 'normal', authorized }
}

/**
 * The mention→triage→reply pipeline: configured-channel gate, input registration
 * (dedup collapses a retry), model-based triage, then route to the existing
 * answer, deferral or configured sandbox. Deterministic commands bypass triage.
 * Thread controls are handled separately from inputs that enter conversation history.
 * A claimed refusal retry keeps the original decision across grant changes.
 * Only authorized users enter registration, command dispatch or triage.
 */
export async function handleMention(
  deps: MentionPipelineDeps,
  event: ChannelMessage,
  onRegistered?: () => Promise<void> | void,
): Promise<void> {
  if (!(await deps.channels.isKnown(event.channelId))) return
  if (isNote(event.text)) return
  if (event.repositoryNoticeOnly) {
    await deliverRepositoryNotice(deps, event)
    return
  }
  const threadTs = replyThreadTs(event)
  if (event.retryRefusal || !(await allowed(deps, event))) {
    return refuseUnauthorized(deps, event, threadTs)
  }
  return dispatchMention(deps, event, threadTs, onRegistered)
}

async function dispatchMention(
  deps: MentionPipelineDeps,
  event: ChannelMessage,
  threadTs: string,
  onRegistered?: () => Promise<void> | void,
): Promise<void> {
  const prompt = event.text
  const restore = parseRestoreCommand(prompt)
  if (restore) return dispatchRestore(deps, { ...event, threadTs }, restore, onRegistered)
  const { control, settings, queue, requiresAuth } = inputRoute(deps, event, threadTs, prompt)
  if (denied(deps, event.userId, requiresAuth)) return refuseCommand(deps, event, threadTs)
  if (settings) return dispatchSettings(deps, { ...event, threadTs }, settings, onRegistered)
  if (control) {
    await onRegistered?.()
    return dispatchControl(deps, event, control, threadTs)
  }
  await registerMention(deps, { ...event, threadTs }, { prompt, queue, onRegistered })
}

interface Registration {
  prompt: string
  queue: PendingInputs | undefined
  onRegistered?: (() => Promise<void> | void) | undefined
}

/** The refusal of a repository the service cannot reach; only a message to the bot is told. */
const accessNotice =
  ({ repositoryAccess }: MentionPipelineDeps, { addressed }: ChannelMessage) =>
  async (repo: string): Promise<string | undefined> =>
    addressed === false ? undefined : repositoryAccess?.(parseRepo(repo), 'read')

/** Confirms a new choice, or one a message only names; true when the message asked nothing else. */
async function confirmRepository(
  deps: MentionPipelineDeps,
  event: ChannelMessage & { threadTs: string },
  repo: string,
  changed: boolean | undefined,
): Promise<boolean> {
  const { channelId, threadTs, text } = event
  const only = isOnlyRepositoryName(text, repo)
  if (changed || only) {
    const reply = { channelId, threadTs, text: presentRepositorySelected(repo) }
    await deps.publisher.publishInThread(reply)
  }
  if (!only) return false
  await completeMention(deps.inputs, event)
  return true
}

async function refuseRepositoryAccess(
  deps: MentionPipelineDeps,
  event: ChannelMessage,
  text: string,
) {
  if (await deps.inputs.rejectWithRepositoryNotice(event, text)) {
    await deliverRepositoryNotice(deps, event)
  }
}

function repositoryRunRefusal(deps: MentionPipelineDeps, event: ChannelMessage) {
  const { repositoryAccess } = deps
  if (!repositoryAccess || event.addressed === false) return
  return async (invocation: SkillRunInvocation) => {
    if (refinementTarget(invocation) === undefined) return false
    const text = await repositoryAccess(parseRepo(invocation.repo), 'issue-write')
    if (!text) return false
    await refuseRepositoryAccess(deps, event, text)
    return true
  }
}

/** The claim survives an uncertain channel attempt, which cannot safely be repeated. */
async function deliverRepositoryNotice(deps: MentionPipelineDeps, event: ChannelMessage) {
  await deps.reaction
  const claimId = randomUUID()
  const text = await deps.inputs.claimRepositoryNotice(event, claimId).catch(async error => {
    // The store may have committed the claim before losing its response.
    await deps.inputs.releaseRepositoryNotice(event, claimId)
    throw error
  })
  if (typeof text !== 'string') return text === false
  try {
    await publishRefusal(deps.publisher, {
      channelId: event.channelId,
      threadTs: replyThreadTs(event),
      text,
    })
  } catch (error) {
    if (!(error instanceof UnsentRefusal)) throw error
    await deps.inputs.releaseRepositoryNotice(event, claimId)
    throw new UnsentRepositoryNotice(error, () => deliverRepositoryNotice(deps, event))
  }
  // Delivered: a failed confirmation leaves the claim held and uncertain, never released or resent.
  await deps.inputs.confirmRepositoryNotice(event, claimId).catch((err: unknown) => {
    deps.logger.warn(
      { event: 'repository_notice.unconfirmed', eventId: event.eventId, err },
      'App refusal delivered, confirmation not saved',
    )
  })
  return true
}

function registerInput(deps: MentionPipelineDeps, event: ChannelMessage & { threadTs: string }) {
  return deps.inputs.register({
    channelId: event.channelId,
    threadTs: event.threadTs,
    teamId: event.teamId,
    eventId: event.eventId,
    text: event.text,
    authorId: event.userId,
    eventTs: event.ts,
    messageTs: event.ts,
    ...(event.addressed !== undefined && { addressed: event.addressed }),
    attachmentNoticePending: !!event.hasAttachments,
  })
}

async function registerMention(
  deps: MentionPipelineDeps,
  event: ChannelMessage & { threadTs: string },
  { prompt, queue, onRegistered }: Registration,
): Promise<void> {
  const registered = await registerInput(deps, event)
  if (!registered.isNew) {
    await deliverRepositoryNotice(deps, event)
    return
  }
  void deps.activity?.mention(event.eventId)
  const route = async (d: MentionPipelineDeps) => {
    const { refusal, selected, changed, question } = await selectRepository(
      d,
      event,
      accessNotice(d, event),
    )
    if (refusal) return refuseRepositoryAccess(d, event, refusal)
    if (question) {
      await d.reaction
      await d.repositories?.ask(question)
      return completeMention(d.inputs, event)
    }
    if (selected && (await confirmRepository(d, event, selected, changed))) return
    return queue ? queueMention(d, event, prompt, queue) : routeInput(d, event, registered.inputId)
  }
  // A held request was acknowledged when it was first sent.
  if (!onRegistered || event.repositoryConfirmed) return route(deps)
  const reaction = Promise.resolve(onRegistered()).then(() =>
    deps.timings?.capture(event.eventId, 'reaction', Math.round(Number(event.ts) * 1000)),
  )
  void reaction.catch(() => {})
  const gated: MentionPipelineDeps = {
    ...deps,
    reaction,
    publisher: {
      publishInThread: async (reply, kind) => {
        await reaction
        return deps.publisher.publishInThread(reply, kind)
      },
    },
  }
  return route(gated)
}

/** An unauthorized control or queued reply is refused only when addressed to the bot. */
function refuseCommand(
  deps: MentionPipelineDeps,
  event: ChannelMessage,
  threadTs: string,
): Promise<void> | undefined {
  if (event.addressed === false) return
  return publishRefusal(deps.publisher, {
    channelId: event.channelId,
    threadTs,
    text: presentUnauthorizedCommand(),
  })
}

/** Unauthorized: refuse a mention (or its retry); other thread replies are dropped silently. */
async function refuseUnauthorized(
  deps: MentionPipelineDeps,
  event: ChannelMessage,
  threadTs: string,
): Promise<void> {
  if (event.retryRefusal && (await deliverRepositoryNotice(deps, event))) return
  if (!event.retryRefusal && event.addressed === false) return
  await publishRefusal(deps.publisher, {
    channelId: event.channelId,
    threadTs,
    text: presentUnauthorized(),
  })
}

async function routeInput(
  deps: MentionPipelineDeps,
  event: ChannelMessage,
  inputId: number,
): Promise<void> {
  const { runs } = deps
  if (!runs) {
    if (await deps.inputs.lease(event)) await deliver(deps, event)
    return
  }
  const { botUserId } = deps.config.channel
  const threadTs = replyThreadTs(event)
  const jobId = runs.activeJobId(event.channelId, threadTs, event.teamId)
  if (!jobId) {
    return runs.run({ ...event, inputId, botUserId }, next => deliver(deps, next))
  }
  if (isDeterministicCommand(event.text)) {
    // Reserve the position before a notice or sandbox startup can yield to another reply.
    await runs.pending.append(jobId, event.text, { inputId }, botUserId)
    return deliverCommand(deps, runs, event, jobId)
  }
  await ingestThreadMessage(
    {
      pending: runs.pending,
      runs,
      publisher: deps.publisher,
      botUserId,
      isAuthorized: message => deps.channels.isKnown(message.channelId),
    },
    { ...event, threadTs, inputId },
  )
  if (event.hasAttachments) await notifyAttachments(deps, event)
}

async function deliverCommand(
  deps: MentionPipelineDeps,
  runs: ThreadRuns,
  event: ChannelMessage,
  jobId: string,
): Promise<void> {
  if (!(await deps.inputs.lease(event))) return
  const { channelId, teamId } = event
  const threadTs = replyThreadTs(event)
  let announce = false
  try {
    await deliver(deps, event, 'command-only')
  } finally {
    // Dispatch unlinks the row. A failed or edited command keeps its original position.
    const requeued = await runs.pending.release(event)
    if (!runs.activeJobId(channelId, threadTs, teamId)) {
      // The original run stopped at this lease. Resume even if the command was consumed.
      await runs.drain(event, jobId, next => deliver(deps, next))
    } else {
      announce = requeued && (await runs.pending.listPending(jobId)).length === 1
    }
  }
  if (announce) {
    await deps.publisher.publishInThread({ channelId, threadTs, text: presentInputQueued() })
  }
}

async function notifyAttachments(deps: MentionPipelineDeps, event: ChannelMessage): Promise<void> {
  const current = await deps.inputs.findByMessageTs({
    ...event,
    threadTs: replyThreadTs(event),
    messageTs: event.ts,
  })
  if (!current || ignoredText(current.text)) return
  if (!(await deps.inputs.takeAttachmentNotice(event))) return
  try {
    await deps.publisher.publishInThread({
      channelId: event.channelId,
      threadTs: replyThreadTs(event),
      text: presentAttachmentsIgnored(),
    })
  } catch (error) {
    await deps.inputs.restoreAttachmentNotice(event)
    throw error
  }
}

/** Only the argument may change under an already authorized skill. */
function skillArgument(prompt: string, skill: string): string | false {
  if (prompt === '') return ''
  const command = parseSkillCommand(prompt)
  return command?.kind === 'run' && command.skill === skill ? command.input : false
}

type Command = NonNullable<ReturnType<typeof parseSkillCommand>>

async function memoryFor(deps: MentionPipelineDeps, event: ChannelMessage, threadTs: string) {
  if (!event.userId || !(await hasRepository(deps, event.channelId))) return undefined
  const source = { channelId: event.channelId, threadTs, authorId: event.userId }
  return deps.memory?.propose.bind(deps.memory, source)
}

/** A budget refusal replaces the reply with its block notice. */
async function processOrRefuse(
  deps: MentionPipelineDeps,
  event: ChannelMessage,
  threadTs: string,
  prompt: string,
): Promise<void> {
  try {
    await processMention(deps, event, threadTs, prompt)
  } catch (error) {
    if (!(error instanceof BudgetRefusal)) throw error
    await deps.publisher.publishInThread({
      channelId: event.channelId,
      threadTs,
      text: presentBudgetBlock(error.block),
    })
  }
}

/** Claim the input once; `accept` judges the latest text in the same write. */
type Claim = (accept?: (text: string) => boolean) => Promise<boolean>

/** Claim and answer plain text; true when a store-read prompt was edited first: read it again. */
async function answerPrompt(
  deps: MentionPipelineDeps,
  event: ChannelMessage,
  claim: Claim,
  { prompt, stored }: { prompt: string; stored: boolean },
): Promise<boolean> {
  let edited = false
  const unchanged = (text: string) => !(edited = text !== prompt)
  if (!(await claim(stored ? unchanged : undefined))) return edited
  await processOrRefuse(deps, event, replyThreadTs(event), prompt)
  return false
}

async function commandContext(
  deps: MentionPipelineDeps,
  event: ChannelMessage,
  { command, claim, work }: { command: Command; claim: Claim; work: WorkRepository },
) {
  const threadTs = replyThreadTs(event)
  const proposeMemory = await memoryFor(deps, event, threadTs)
  let reroute = false
  const ctx: SkillCommandContext = {
    ...skillContext(deps, work),
    channelId: event.channelId,
    threadTs,
    teamId: event.teamId,
    userId: event.userId,
    eventId: event.eventId,
    refuseRun: repositoryRunRefusal(deps, event),
    announce: async () => {
      const text = work.kind === 'ready' && work.notice
      const { channelId } = event
      if (text) await deps.publisher.publishInThread({ channelId, threadTs, text })
    },
    ...(deps.timings && { requestedMs: deps.timings.now() }),
    ...(proposeMemory && { proposeMemory }),
    consumeInput: async () => {
      if (command.kind !== 'run') return false
      let argument = false as string | false
      const claimed = await claim(text => {
        argument = skillArgument(text, command.skill)
        reroute = argument === false
        return !reroute
      })
      return claimed ? argument : false
    },
  }
  return { ctx, rerouted: () => reroute }
}

const scoped = (deps: MentionPipelineDeps, event: ChannelMessage): MentionPipelineDeps =>
  deps.scope ? { ...deps, ...deps.scope(event) } : deps

async function deliver(
  base: MentionPipelineDeps,
  event: ChannelMessage,
  mode?: 'command-only',
): Promise<void> {
  const deps = scoped(base, event)
  const threadTs = replyThreadTs(event)
  const key = { ...event, threadTs, messageTs: event.ts }
  const latest = () => deps.inputs.findByMessageTs(key)
  let consumed = false
  const claim: Claim = async accept => {
    if (!consumed) return (consumed = (await deps.inputs.consumeText(event, accept)) !== undefined)
    if (!accept) return true
    const current = await latest()
    return !!current && accept(current.text)
  }
  if (event.hasAttachments) await notifyAttachments(deps, event)
  let live: { text: string } | undefined = event.hasAttachments ? await latest() : event
  // Text read from the store can be edited before the claim; a mention's own text cannot.
  let stored = !!event.hasAttachments
  while (live) {
    if (ignoredText(live.text)) {
      await deps.inputs.remove(key)
      return
    }
    const prompt = live.text
    const command = parseSkillCommand(prompt)
    if (!command) {
      if (mode === 'command-only') return
      if (!(await answerPrompt(deps, event, claim, { prompt, stored }))) break
      live = await latest()
      continue
    }
    const work = await workRepository(deps, key)
    const { ctx, rerouted } = await commandContext(deps, event, { command, claim, work })
    await runCommand(deps, event, { ctx, command, prompt, claim, work })
    if (!rerouted()) break
    // The old sandbox has stopped. Resolve the latest intent with fresh grants.
    live = await latest()
    stored = true
  }
  if (consumed) await deps.inputs.complete(event)
}

/** Skill runs take their slot from Admission's shared budget; a status reply counts as answered. */
async function runCommand(
  deps: MentionPipelineDeps,
  event: ChannelMessage,
  {
    ctx,
    command,
    prompt,
    claim,
    work,
  }: {
    ctx: SkillCommandContext
    command: Command
    prompt: string
    claim: Claim
    work: WorkRepository
  },
): Promise<void> {
  if (command.kind !== 'status' && work.kind !== 'ready') {
    const { channelId, threadTs } = ctx
    if (await claim())
      await deps.publisher.publishInThread({ channelId, threadTs, text: work.text })
    return
  }
  await routeCommand(deps, ctx, prompt, claim)
  if (command.kind === 'status') void deps.activity?.answered(event.eventId)
}

async function completeMention(inputs: InputStore, event: ChannelMessage): Promise<void> {
  await inputs.consume(event)
  await inputs.complete(event)
}

/** A reply while a sandbox job is open joins the next run's FIFO. */
async function queueMention(
  deps: MentionPipelineDeps,
  event: ChannelMessage & { threadTs: string },
  prompt: string,
  pending: PendingInputs,
): Promise<void> {
  if (!(await deps.inputs.lease(event))) return
  if (event.hasAttachments) await notifyAttachments(deps, event)
  const key = jobKey(event)
  const job = deps.jobs?.get(key)
  const { botUserId } = deps.config.channel
  // Idle inputs join the same FIFO without a queued-during-run notice.
  if (!job?.activeRunId) {
    await pending.append(queueKey(event), prompt, standalone(event), botUserId)
    return completeMention(deps.inputs, event)
  }
  const firstInRun = !job.hasQueuedFollowUp
  await ingestThreadMessage(
    {
      pending,
      firstInRun,
      onQueued() {
        if (firstInRun) deps.jobs?.set(key, { ...job, hasQueuedFollowUp: true })
        return completeMention(deps.inputs, event)
      },
      runs: { activeJobId: () => queueKey(event) },
      isAuthorized: message => authorized(deps, message.userId),
      publisher: deps.publisher,
      botUserId,
    },
    event,
  )
}
function standalone({
  teamId,
  channelId,
  threadTs,
  userId,
  ts,
}: ChannelMessage & { threadTs: string }) {
  return { ...(teamId && { teamId }), channelId, threadTs, userId, messageTs: ts }
}
/** Whether the text may be about the backlog; a repository's own tracker decides which keys count. */
async function mayBeBacklog(deps: MentionPipelineDeps, channelId: string, prompt: string) {
  const teamKey = deps.repositories?.trackerOf
    ? deps.config.linear?.teamKey
    : teamKeyOf(deps, channelId)
  if (isDeterministicCommand(prompt) || !isBacklogQuestion(prompt, teamKey)) return false
  return hasRepository(deps, channelId)
}

/** Answers a backlog question once its repository and tracker are known; false when it is not one. */
async function handleBacklog(
  deps: MentionPipelineDeps,
  event: ChannelMessage,
  threadTs: string,
  prompt: string,
): Promise<boolean> {
  const { teamId, channelId, eventId: jobId, userId } = event
  if (!(await mayBeBacklog(deps, channelId, prompt))) return false
  const thread = { teamId, channelId, threadTs }
  const work = await workRepository(deps, thread)
  if (work.kind !== 'ready') {
    await inCoordinatorSlot(deps, () => askRepository(deps, event, prompt, work))
    return true
  }
  const { repo } = work
  const read = (tracker?: BacklogTracker) => answerBacklog(deps, event, { repo, tracker }, prompt)
  const { repositories } = deps
  if (!repositories?.trackerOf) return read().then(() => true)
  const tracker = await repositories.trackerOf({ ...thread, repo, jobId, userId }, read)
  // Undefined: held until the thread says which tracker it is.
  if (!tracker) return true
  if (!isBacklogQuestion(prompt, tracker.teamKey)) return false
  return read(tracker).then(() => true)
}

/** No repository yet: proposes the one the thread suggests, else asks which. */
async function askRepository(
  deps: MentionPipelineDeps,
  event: ChannelMessage,
  prompt: string,
  work: Exclude<WorkRepository, { kind: 'ready' }>,
): Promise<void> {
  const { teamId, channelId, eventId, userId } = event
  const thread = { teamId, channelId, threadTs: replyThreadTs(event) }
  const { repositories } = deps
  if (work.kind === 'choose' && repositories && userId) {
    const conv = { ...thread, eventId, authorId: userId, eventTs: event.ts }
    const history = await conversationHistory(deps, conv)
    const client = (await answerClient(deps)) ?? deps.anthropic
    const repo = await suggestRepository(client, { allowed: work.allowed, history, prompt })
    if (repo) return repositories.ask(repositoryQuestion({ ...thread, userId, ts: event.ts }, repo))
  }
  await deps.publisher.publishInThread({ ...thread, text: work.text })
}

const inCoordinatorSlot = <T>({ tracker }: MentionPipelineDeps, run: () => Promise<T>) =>
  tracker ? tracker.runCoordinator(run) : run()

async function answerBacklog(
  deps: MentionPipelineDeps,
  event: ChannelMessage,
  source: { repo: string; tracker: BacklogTracker | undefined },
  prompt: string,
): Promise<void> {
  deps.logger.info(
    { event: 'triage.decision', outcome: 'backlog', eventId: event.eventId },
    'triage decision',
  )
  const { text, answered } = await backlogReply(deps, event.channelId, source, prompt)
  await deps.publisher.publishInThread({
    channelId: event.channelId,
    threadTs: replyThreadTs(event),
    text,
  })
  if (answered) void deps.activity?.answered(event.eventId)
}

async function processMention(
  deps: MentionPipelineDeps,
  event: ChannelMessage,
  threadTs: string,
  prompt: string,
): Promise<void> {
  if (await handleBacklog(deps, event, threadTs, prompt)) return
  const proposeMemory = await memoryFor(deps, event, threadTs)
  const result = await coordinateMention(deps, event, threadTs, { prompt, proposeMemory })
  if (result === SANDBOX && deps.sandbox)
    return runSandbox(
      { ...deps, sandbox: deps.sandbox },
      event,
      { prompt, proposeMemory },
      deps.reaction ?? Promise.resolve(),
    )
  if (result === SANDBOX || result === null) return
  await deps.publisher.publishInThread({ channelId: event.channelId, threadTs, text: result })
}

const SANDBOX = Symbol('sandbox')

/** Deps whose client is the resolved answer model, or the refusal text; resolved once per mention. */
async function withAnswerModel(
  deps: MentionPipelineDeps,
  prompt: string,
): Promise<MentionPipelineDeps | string> {
  if (!prompt.trim() || isDeterministicCommand(prompt)) return deps
  const chosen = await deps.answerModel?.()
  if (!chosen) return deps
  return chosen.ok
    ? { ...deps, anthropic: chosen.client }
    : presentModelRefused(chosen.requested, chosen.allowed, chosen.origin)
}

/** Triage and reply under the coordinator slot; a sandbox run starts outside it. */
async function coordinateMention(
  deps: MentionPipelineDeps,
  event: ChannelMessage,
  threadTs: string,
  { prompt, proposeMemory }: { prompt: string; proposeMemory: ProposeMemory | undefined },
): Promise<string | null | typeof SANDBOX> {
  const chatOnly = !(await hasRepository(deps, event.channelId))
  const sandbox = chatOnly ? undefined : deps.sandbox
  const coordinate = async () => {
    const answerDeps = await withAnswerModel(deps, prompt)
    if (typeof answerDeps === 'string') return answerDeps
    const { teamId, channelId } = event
    const thread = { teamId, channelId, threadTs }
    const offered = await threadConnectors(answerDeps, thread)
    const { connectors } = offered
    const writes = await enabledWrites(answerDeps, channelId, offered)
    const conv = {
      ...thread,
      eventId: event.eventId,
      proposeMemory,
      authorId: event.userId,
      eventTs: event.ts,
      ...offered,
    }
    const history =
      chatOnly && prompt.trim() && !isDeterministicCommand(prompt)
        ? await conversationHistory(deps, conv)
        : undefined
    const outcome = await triageMention(
      { anthropic: deps.anthropic, logger: deps.logger, chatOnly, history, connectors, writes },
      prompt,
      { eventId: event.eventId },
    )
    if (sandbox && event.userId && startsWork(outcome))
      return sandboxOrAsk(answerDeps, event, prompt)
    if (outcome.kind === 'answer') {
      await postAnswer(answerDeps, conv, prompt, history)
      return null
    }
    return replyFor(answerDeps, outcome, conv, { prompt, chatOnly, history })
  }
  return inCoordinatorSlot(deps, coordinate)
}

const startsWork = (outcome: TriageOutcome) =>
  outcome.kind === 'sandbox-needed' && !outcome.deferOnly

/** Work starts once its repository is known; until then the thread is asked. */
async function sandboxOrAsk(deps: MentionPipelineDeps, event: ChannelMessage, prompt: string) {
  const work = await workRepository(deps, { ...event, threadTs: replyThreadTs(event) })
  if (work.kind === 'ready') return SANDBOX
  await askRepository(deps, event, prompt, work)
  return null
}

/**
 * The enabled Connectors the thread keeps, and its own selection if any. None when the answer
 * model's client cannot call tools, so triage does not count on them.
 */
async function threadConnectors(
  { anthropic, connectorTools, modelSettings }: MentionPipelineDeps,
  thread: ThreadKey,
): Promise<{ connectors: readonly string[]; selected?: readonly string[] | undefined }> {
  if (!connectorTools || !anthropic.toolReply) return { connectors: [] }
  const selected = (await modelSettings?.threads.getThreadSettings(thread))?.connectors
  return { connectors: await connectorTools.enabledFor(thread.channelId, selected), selected }
}

async function enabledWrites(
  { connectorTools }: MentionPipelineDeps,
  channelId: string,
  { connectors, selected }: Awaited<ReturnType<typeof threadConnectors>>,
): Promise<readonly string[]> {
  if (!connectors.length || !connectorTools) return []
  return connectorTools.writesFor(channelId, selected)
}

async function postAnswer(
  deps: MentionPipelineDeps,
  conv: Conversation,
  prompt: string,
  history?: readonly string[],
) {
  const { text, failed } = await answerText(deps, conv, prompt, history)
  const reply = failed ? text : presentAnswer(text)
  await deps.publisher.publishInThread({
    channelId: conv.channelId,
    threadTs: conv.threadTs,
    text: reply,
  })
  if (!failed) void deps.activity?.answered(conv.eventId)
}

type SandboxDeps = MentionPipelineDeps & { sandbox: SandboxConversationDeps }
interface SandboxWork {
  prompt: string
  proposeMemory: ProposeMemory | undefined
  restore?: string
}

/** Channel membership authorizes restore. Claim it once, outside the model and input queue. */
async function dispatchRestore(
  deps: MentionPipelineDeps,
  event: ChannelMessage & { threadTs: string },
  restore: string,
  onRegistered?: () => Promise<void> | void,
) {
  if (!(await registerInput(deps, event)).isNew) return
  await onRegistered?.()
  if (!(await deps.inputs.lease(event))) return
  await completeMention(deps.inputs, event)
  const run = scoped(deps, event)
  if (!run.sandbox || !run.sandboxes || !run.patches)
    return run.publisher.publishInThread({
      ...reply(event),
      text: presentSessionOpenFailed(UNAVAILABLE),
    })
  const prompt =
    'The saved patch is already applied. Leave the files unchanged and wait for instructions.'
  return runSandbox(
    { ...run, sandbox: run.sandbox },
    event,
    { prompt, restore, proposeMemory: undefined },
    Promise.resolve(),
  )
}

async function runSandbox(
  deps: SandboxDeps,
  event: ChannelMessage,
  work: SandboxWork,
  reaction: Promise<void>,
): Promise<void> {
  const { inputs } = deps
  const { teamId, channelId } = event
  const thread = { teamId, channelId, threadTs: replyThreadTs(event) }
  try {
    await inSandboxSlot(deps, event, async () => {
      const text = await startWork(deps, event, work, reaction)
      if (text) await deps.publisher.publishInThread({ ...reply(thread), text })
    })
  } catch (error) {
    // The sandbox has already handled this input. Recovery must not start another run.
    await inputs.consume(event)
    await inputs.complete(event)
    throw error
  }
}

const reply = ({ channelId, threadTs }: ThreadKey) => ({ channelId, threadTs })

async function requestedRepository(
  deps: SandboxDeps,
  thread: ThreadKey,
  restore?: string,
): Promise<WorkRepository> {
  if (!restore) return workRepository(deps, thread)
  const state = deps.sandboxes && (await currentState(deps.sandboxes, jobKey(thread)))
  if (state === 'active' || state === 'idle')
    return { kind: 'refused', text: 'This thread already has a sandbox. Restore in a new thread.' }
  if (!canStartRun({ ...deps.sandbox, ...thread }))
    return { kind: 'refused', text: presentSessionNotReady() }
  return restoreRepository(deps, thread, restore, repo =>
    deps.repositoryAccess?.(parseRepo(repo), 'read'),
  )
}

/** Runs the thread's work to its end, or answers why nothing was started. */
async function startWork(
  deps: SandboxDeps,
  event: ChannelMessage,
  { prompt, proposeMemory, restore }: SandboxWork,
  reaction: Promise<void>,
): Promise<string | undefined> {
  const thread = threadOf(event)
  // Read again: the list may have changed while the run waited for its slot.
  const work = await requestedRepository(deps, thread, restore)
  if (work.kind !== 'ready') return work.text
  const plan = await startPlan(deps, thread)
  if (typeof plan === 'string') return plan
  const { repo, notice } = work
  if (notice) await deps.publisher.publishInThread({ ...reply(thread), text: notice })
  const request = {
    thread,
    repo,
    prompt,
    patch: work.patch,
    userId: event.userId,
    snapshot: plan?.snapshot,
    before: { eventId: event.eventId, eventTs: event.ts },
  }
  const context = await threadContext(deps, request)
  const run = { ...request, ...(context && { context }) }
  if (plan?.provider === 'docker-pi' && deps.handOff)
    return (await deps.handOff(run)) ? undefined : presentSessionOpenFailed(UNAVAILABLE)
  await runConversation(conversationDeps(deps), run, { reaction, proposeMemory })
  return undefined
}

const threadOf = (event: ChannelMessage): ThreadKey => ({
  ...{ teamId: event.teamId, channelId: event.channelId, threadTs: replyThreadTs(event) },
})

const conversationDeps = (deps: SandboxDeps): ConversationDeps => ({
  sandbox: measured(deps),
  threads: deps.repositories?.threads,
  sandboxes: deps.sandboxes,
  logger: deps.logger,
})

/** Characters of the thread a new sandbox is told. */
const THREAD_CONTEXT_CAP = 12_000

/** What a sandbox that replaces the thread's last one is told; nothing for the first. */
export async function threadContext(
  { sandboxes, inputs }: Pick<MentionPipelineDeps, 'sandboxes' | 'inputs'>,
  { thread, before, context, userId, patch }: ConversationRun,
) {
  if (patch) return undefined
  if (!before) return context
  const sandbox = await sandboxes?.store.get(jobKey(thread))
  if (!sandbox) return undefined
  const { eventId, eventTs } = before
  const prior = await precedingInputs(inputs, {
    ...thread,
    eventId,
    eventTs,
    authorId: userId ?? '',
  })
  const accepted = prior
    .filter(input => !input.passive && isModelInput(input.text))
    .map(({ eventTs = '0', authorId, text }) => ({ at: sentAtMillis(eventTs), authorId, text }))
  return buildThreadContext(accepted, sandbox.results, THREAD_CONTEXT_CAP)
}

const measured = ({ sandbox, timings, activity }: SandboxDeps): SandboxConversationDeps => ({
  ...sandbox,
  requestedMs: timings?.now() ?? Date.now(),
  ...(timings && { timings }),
  ...(activity && { activity }),
})

const UNAVAILABLE = 'the sandbox is unavailable'

/** What to start with, or what the thread is told instead; undefined ⇒ as configured. */
async function startPlan({ planStart, sandboxes, logger }: MentionPipelineDeps, thread: ThreadKey) {
  try {
    if (await sandboxes?.busy?.(thread)) return presentSessionNotReady()
    const plan = await planStart?.(thread)
    return !plan || plan.ok ? plan : presentStartRefused(plan.refusal)
  } catch (err) {
    logger.error({ event: 'sandbox.plan.failed', err }, 'sandbox start not planned')
    return presentSessionOpenFailed(UNAVAILABLE)
  }
}

/** A policy store that cannot answer denies: access is never granted by default. */
async function allowed(
  deps: Pick<MentionPipelineDeps, 'allowlist' | 'logger'>,
  event: ChannelMessage,
  check: typeof authorize | typeof isAdmin = authorize,
): Promise<boolean> {
  try {
    return await check(deps.allowlist, event.channelId, event.userId)
  } catch {
    deps.logger.warn({ event: 'allowlist.unavailable' }, 'channel policy unavailable')
    return false
  }
}

/** At most four sandbox runs at once; a grant revoked while waiting is checked again. */
async function inSandboxSlot(
  deps: MentionPipelineDeps,
  event: ChannelMessage,
  run: () => Promise<void>,
): Promise<void> {
  if (!deps.sandboxQueue) return run()
  await deps.sandboxQueue.run(async () => {
    if (await allowed(deps, event)) return run()
    await deps.publisher.publishInThread({
      channelId: event.channelId,
      threadTs: replyThreadTs(event),
      text: presentUnauthorized(),
    })
  })
}

type ChangeDeps = Pick<
  MentionPipelineDeps,
  'config' | 'channels' | 'allowlist' | 'inputs' | 'pending' | 'publisher'
>

async function applyEdit(deps: ChangeDeps, change: ChannelChange) {
  const { channelId, messageTs, text = '' } = change
  const key = { ...change, botUserId: deps.config.channel.botUserId }
  const prompt = text
  // A command or note may be edited back into a question before dispatch.
  if ((await deps.pending?.edit(channelId, messageTs, prompt, key)) === 'replaced') {
    return 'replaced' as const
  }
  return deps.inputs.edit(key, text)
}

/**
 * Apply a user's edit/deletion of an earlier message to its registered input:
 * pending inputs change or vanish, acted-on ones stay immutable (edit → notice,
 * delete → revoked). Messages that were never inputs are no-ops.
 */
export async function handleMessageChange(deps: ChangeDeps, change: ChannelChange): Promise<void> {
  if (!(await deps.channels.isKnown(change.channelId))) return
  const { channelId, messageTs } = change
  if (change.kind === 'deleted') {
    if ((await deps.pending?.remove(channelId, messageTs, change)) === 'removed') return
    await deps.inputs.remove(change)
    return
  }
  // An edit is new content: a revoked author cannot rewrite a pending input (#21).
  if (!(await authorize(deps.allowlist, channelId, change.userId))) return
  const threadTs = change.threadTs ?? messageTs
  if ((await applyEdit(deps, { ...change, threadTs })) !== 'acted-on') return
  await deps.publisher.publishInThread({
    channelId,
    threadTs,
    text: presentAlreadyActedOn(),
  })
}
