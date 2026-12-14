import type { MemoryProposals, ProposeMemory } from '@learnn/execution'
import type { AppConfig, Logger } from '@learnn/shared'
import type { ConnectorStateStore, GitHubBacklogApi, RepoRef, WorkQueue } from '@learnn/connectors'
import {
  authorize,
  isBoundChannel,
  ingestThreadMessage,
  parseSkillCommand,
  presentAnswer,
  presentBudgetBlock,
  presentError,
  presentSandboxNeeded,
  presentMixed,
  presentClarification,
  parseThreadCommand,
  isCommandAuthorized,
  presentStopConfirmed,
  presentAlreadyStopped,
  presentJobClosed,
  presentResumeConfirmed,
  presentResumeStillBlocked,
  presentNothingToResume,
  presentUnauthorizedCommand,
  presentAttachmentsIgnored,
  presentSkillList,
  presentSkillUnavailable,
  presentUnauthorized,
  type AllowlistStore,
  type InputStore,
  type PendingInputs,
  type ThreadCommand,
  type BudgetView,
} from '@learnn/collaboration'
import { revokeRun, type RunCapabilityStore, type SandboxProvider } from '@learnn/execution'
import {
  isActionableMention,
  publishRefusal,
  replyThreadTs,
  stripMention,
  type SlackMessageEvent,
  type SlackPublisher,
} from '@learnn/slack'
import { openSandboxConversation, type SandboxConversationDeps } from './sandbox-conversation.js'
import { triageMention, isDeterministicCommand, type TriageOutcome } from './triage/index.js'
import { answerBacklog, isBacklogQuestion, parseBacklogQuery } from './backlog.js'
import { handleSkillCommand, postStatus, type SkillCommandDeps } from './skills/dispatch.js'
import { BudgetRefusal, generateReply, type AnthropicClient } from './coordinator.js'
import type { RunIssuer } from './sandbox-run.js'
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

/** The per-thread job store the pipeline reads/writes to apply `stop`/`resume`. */
export interface JobStore {
  get(threadTs: string): JobState | null
  set(threadTs: string, job: JobState): void
}

export interface MentionPipelineDeps {
  config: AppConfig
  allowlist: Pick<AllowlistStore, 'isAllowed'>
  memory?: MemoryProposals
  inputs: InputStore
  pending?: PendingInputs
  anthropic: AnthropicClient
  publisher: Pick<SlackPublisher, 'publishInThread'>
  /** Read-only PM-tool connector used to ground backlog answers. */
  backlog: GitHubBacklogApi
  sandbox?: SandboxConversationDeps
  logger: Logger
  /** Budget view for `status` (read-only). */
  budget?: () => BudgetView
  /** Connector state + queue read model: `status` reports it and blocks skills on revoked connectors. */
  connectors?: { state: ConnectorStateStore; queue: WorkQueue }
  /** Deterministic `run`/`skills`/`status` handling; absent ⇒ status answered, skills/run get a none-available notice. */
  commands?: Omit<SkillCommandDeps, 'inputs' | 'publisher' | 'botName' | 'logger'>
  /** Execution capability store; a `stop` revokes the active run through it. */
  execution?: RunIssuer
  /** Per-thread job state the `stop`/`resume` dispatch reads and writes. */
  jobs?: JobStore
  /** Slack user ids allowed to run thread commands (authorization is by id). */
  commandAllowlist?: readonly string[]
  /** Sandbox provider; a `stop` stops the job's run through it after revoking. */
  provider?: Pick<SandboxProvider, 'stop'>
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

/** Slack has already deduplicated the raw command. Never add it to model history. */
async function dispatchThreadCommand(
  deps: MentionPipelineDeps,
  event: SlackMessageEvent,
  command: ThreadCommand,
  threadTs: string,
): Promise<void> {
  const { jobs, execution } = deps
  const publish = (text: string): Promise<void> =>
    deps.publisher.publishInThread({ channelId: event.channelId, threadTs, text })

  if (!jobs || !execution) return publish(presentError(deps.config.slack.botName))

  const post = (text: string) => serializeReply(jobs, threadTs, () => publish(text))
  const ctx: CommandCtx = { jobs, execution, threadTs, post }
  const reply = await serializeCommand(jobs, threadTs, () => {
    const job = jobs.get(threadTs)
    return command === 'stop' ? applyStop(deps, ctx, job) : applyResume(ctx, job)
  })
  await post(reply)
}

interface CommandCtx {
  jobs: JobStore
  execution: RunCapabilityStore
  threadTs: string
  post: (text: string) => Promise<void>
}

/** Apply the block to the latest state of the same run, preserving concurrent updates. */
function recordStop(ctx: CommandCtx, job: JobState, pending: boolean): boolean {
  const current = ctx.jobs.get(ctx.threadTs)
  if (
    current?.status !== 'open' ||
    current.jobId !== job.jobId ||
    current.activeRunId !== job.activeRunId
  ) {
    return false
  }
  ctx.jobs.set(ctx.threadTs, withManualStop(current, pending))
  return true
}

function stopBeforeOpen({ jobs, threadTs }: CommandCtx): string {
  const job = jobs.get(threadTs) ?? { blocks: [], queuedInputs: [] }
  jobs.set(threadTs, withManualStop({ ...job, status: 'open', activeRunId: null }, false))
  return presentStopConfirmed()
}

function stopDuringStart(
  deps: MentionPipelineDeps,
  ctx: CommandCtx,
  starting: StartingRun,
): string {
  const { jobs, threadTs, post } = ctx
  if (starting.cancelDiscovery) {
    starting.cancelDiscovery()
    return stopBeforeOpen(ctx)
  }
  starting.stop = async started => {
    const reply = await serializeCommand(jobs, threadTs, () => {
      if (!started) return stopBeforeOpen(ctx)
      if (jobs.get(threadTs)?.activeRunId !== started.activeRunId) return undefined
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
  const { jobs, execution, threadTs } = ctx
  const starting = startingRun(jobs, threadTs)
  if (starting) return stopDuringStart(deps, ctx, starting)
  if (job === null) return presentJobClosed()
  const botName = deps.config.slack.botName
  const result = await stopJob(job, { revoke: runId => revokeRun(runId, execution) })
  if (result.outcome !== 'stopped') return stopReply(result.outcome, botName)
  if (job.activeRunId !== null && job.jobId !== undefined) {
    if (!recordStop(ctx, job, true)) return presentError(botName)
    try {
      if (!deps.provider) throw new Error('Missing sandbox provider')
      await deps.provider.stop(job.jobId)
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

function applyResume({ jobs, threadTs }: CommandCtx, job: JobState | null): string {
  const starting = startingRun(jobs, threadTs)
  if (starting?.stop) {
    delete starting.stop
    return job?.blocks.length ? presentResumeStillBlocked() : presentResumeConfirmed()
  }
  if (job === null) return presentNothingToResume()
  if (job.stopPending) return 'Stop is pending. Retry `stop` before resuming.'
  const result = resumeJob(job)
  jobs.set(threadTs, result.job)
  return resumeReply(result.outcome)
}

/** Parse the bound channel's `owner/name` repo string into a connector ref. */
export function parseRepo(repo: string): RepoRef {
  const slash = repo.indexOf('/')
  if (slash < 0) return { owner: repo, name: '' }
  return { owner: repo.slice(0, slash), name: repo.slice(slash + 1) }
}

/**
 * A backlog question is routed deterministically to the PM-tool connector (no
 * model call); a write part is declined and the read-only portion answered.
 */
async function backlogReply(deps: MentionPipelineDeps, prompt: string): Promise<string> {
  return answerBacklog(
    {
      backlog: deps.backlog,
      repo: parseRepo(deps.config.channel.repo),
      botName: deps.config.slack.botName,
      logger: deps.logger,
    },
    parseBacklogQuery(prompt),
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
  /** Slack ts of the live event: context only lists inputs sent before it. */
  eventTs: string
}

/** Slack ts order (seconds, then microseconds) — lexical compare breaks on differing digit counts. */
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

/** Prepend a conversation's earlier inputs (send order by event ts) to the prompt; the send-order cutoff precedes the window; none ⇒ unchanged. */
function withContext(deps: MentionPipelineDeps, conv: Conversation, prompt: string): string {
  const prior = deps.inputs
    .readConversation({ ...conv, beforeEventId: conv.eventId, limit: Number.MAX_SAFE_INTEGER })
    .filter(i => sentBefore(i, conv))
    // Earlier versions stored thread controls as inputs.
    .filter(i => parseThreadCommand(stripMention(i.text, deps.config.slack.botUserId)) === null)
    .slice(-CONTEXT_LIMIT)
    .map(i => tagged(i.authorId, stripMention(i.text, deps.config.slack.botUserId)))
  if (prior.length === 0) return prompt
  return `Earlier in this conversation (in send order):\n${prior.map(t => `- ${t}`).join('\n')}\n\nCurrent message:\n${tagged(conv.authorId, prompt)}`
}

/** Compose the read-only answer for an answerable (or the answerable part of a mixed) request. */
async function answerText(
  deps: MentionPipelineDeps,
  conv: Conversation,
  prompt: string,
): Promise<string | null> {
  const result = await generateReply(
    deps.anthropic,
    withContext(deps, conv, prompt),
    conv.proposeMemory,
  )
  return result.ok ? result.text : null
}

/** Render an outcome handled by the read-only reply path. */
async function replyFor(
  deps: MentionPipelineDeps,
  outcome: Exclude<TriageOutcome, { kind: 'bypass' }>,
  conv: Conversation,
  prompt: string,
): Promise<string> {
  const botName = deps.config.slack.botName
  switch (outcome.kind) {
    case 'clarify':
      return presentClarification(botName)
    case 'sandbox-needed':
      return presentSandboxNeeded(outcome.deferred)
    case 'notice':
      return presentError(botName)
    case 'answer': {
      const answer = await answerText(deps, conv, prompt)
      return answer === null ? presentError(botName) : presentAnswer(answer)
    }
    case 'mixed': {
      const answer = await answerText(deps, conv, prompt)
      return answer === null ? presentError(botName) : presentMixed(answer, outcome.deferred)
    }
  }
}

function skillContext(deps: MentionPipelineDeps, channelId: string, threadTs: string) {
  return {
    channelId,
    threadTs,
    repo: deps.config.channel.repo,
    registered: true,
    ...(deps.pending && { pending: deps.pending }),
    ...(deps.jobs && { jobs: deps.jobs }),
    ...(deps.execution && { execution: deps.execution }),
  }
}

/** Deterministic `run`/`skills`/`status` handling; true when handled (no triage). */
async function routeCommand(
  deps: MentionPipelineDeps,
  conv: Conversation,
  prompt: string,
): Promise<boolean> {
  const ctx = {
    ...skillContext(deps, conv.channelId, conv.threadTs),
    proposeMemory: conv.proposeMemory,
  }
  if (deps.commands !== undefined) {
    return handleSkillCommand(
      {
        ...(deps.connectors ? { connectorState: deps.connectors.state } : {}),
        ...deps.commands,
        ...(deps.connectors ? { connectors: deps.connectors } : {}),
        inputs: deps.inputs,
        publisher: deps.publisher,
        ...(deps.budget && { budget: deps.budget }),
        botName: deps.config.slack.botName,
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
        publisher: deps.publisher,
        ...(deps.budget && { budget: deps.budget }),
        ...(deps.connectors ? { connectors: deps.connectors } : {}),
      },
      ctx,
    )
  } else {
    const text =
      command.kind === 'list' ? presentSkillList([]) : presentSkillUnavailable(command.skill)
    await deps.publisher.publishInThread({ channelId: ctx.channelId, threadTs: ctx.threadTs, text })
  }
  return true
}

function authorized(deps: MentionPipelineDeps, userId: string): boolean {
  return isCommandAuthorized(userId, deps.commandAllowlist ?? deps.config.commandAllowlist)
}

function inputRoute(deps: MentionPipelineDeps, threadTs: string, prompt: string) {
  const command = parseThreadCommand(prompt)
  const skill = parseSkillCommand(prompt)
  if (command || skill) {
    return { command, requiresAuth: command !== null || skill?.kind === 'run' }
  }
  const { jobs } = deps
  const queue =
    jobs && (jobs.get(threadTs)?.status === 'open' || startingRun(jobs, threadTs))
      ? deps.pending
      : undefined
  return { queue, requiresAuth: !!queue }
}

/**
 * The mention→triage→reply pipeline: bound-channel gate, input registration
 * (dedup collapses a retry), model-based triage, then route to the existing
 * answer, deferral or configured sandbox. Deterministic commands bypass triage.
 * Thread controls are handled separately from inputs that enter conversation history.
 * A claimed refusal retry keeps the original decision across grant changes.
 * Only authorized mentions enter registration, command dispatch or triage.
 */
export async function handleMention(
  deps: MentionPipelineDeps,
  event: SlackMessageEvent,
  onRegistered?: () => Promise<void> | void,
): Promise<void> {
  if (!isBoundChannel(deps.config, event.channelId)) return
  if (!isActionableMention(event, deps.config.slack.botUserId)) return
  const threadTs = replyThreadTs(event)
  const thread = { channelId: event.channelId, threadTs }
  if (event.retryRefusal || !authorize(deps.allowlist, event.channelId, event.userId)) {
    return publishRefusal(deps.publisher, { ...thread, text: presentUnauthorized() })
  }
  const prompt = stripMention(event.text, deps.config.slack.botUserId)
  const { command, queue, requiresAuth } = inputRoute(deps, threadTs, prompt)
  if (requiresAuth && !authorized(deps, event.userId)) {
    return publishRefusal(deps.publisher, { ...thread, text: presentUnauthorizedCommand() })
  }
  if (command) {
    await onRegistered?.()
    return dispatchThreadCommand(deps, event, command, threadTs)
  }
  await registerMention(deps, { ...event, threadTs }, { prompt, queue, onRegistered })
}

interface Registration {
  prompt: string
  queue: PendingInputs | undefined
  onRegistered?: (() => Promise<void> | void) | undefined
}

/** A registered mention: the event, its thread, its text and the Slack acknowledgement. */
interface Mention {
  event: SlackMessageEvent
  threadTs: string
  prompt: string
  reaction: Promise<void>
}

async function registerMention(
  deps: MentionPipelineDeps,
  event: SlackMessageEvent & { threadTs: string },
  { prompt, queue, onRegistered }: Registration,
): Promise<void> {
  const { threadTs } = event
  const thread = { channelId: event.channelId, threadTs }
  const { isNew } = deps.inputs.register({
    ...thread,
    teamId: event.teamId,
    eventId: event.eventId,
    text: event.text,
    authorId: event.userId,
    eventTs: event.ts,
  })
  if (!isNew) return
  const reaction = Promise.resolve(onRegistered?.())
  deps.inputs.lease(event)
  const notice =
    event.hasAttachments === true &&
    reaction.then(() =>
      deps.publisher.publishInThread({ ...thread, text: presentAttachmentsIgnored() }),
    )
  if (queue) {
    await Promise.all([notice, queueMention(deps, event, prompt, queue)])
    return
  }
  await Promise.all([notice, answerMention(deps, { event, threadTs, prompt, reaction })])
  completeMention(deps.inputs, event)
}

function completeMention(inputs: InputStore, event: SlackMessageEvent): void {
  inputs.consume(event)
  inputs.complete(event)
}

async function answerMention(deps: MentionPipelineDeps, mention: Mention): Promise<void> {
  const { event, threadTs, reaction } = mention
  const thread = { channelId: event.channelId, threadTs }
  try {
    await processMention(deps, mention)
  } catch (error) {
    if (!(error instanceof BudgetRefusal)) throw error
    await reaction
    await deps.publisher.publishInThread({ ...thread, text: presentBudgetBlock(error.block) })
  }
}

function queueMention(
  deps: MentionPipelineDeps,
  event: SlackMessageEvent & { threadTs: string },
  prompt: string,
  pending: PendingInputs,
) {
  const job = deps.jobs?.get(event.threadTs)
  // Idle inputs join the same FIFO without a queued-during-run notice.
  if (!job?.activeRunId) {
    pending.append(queueKey(event.channelId, event.threadTs), prompt)
    return completeMention(deps.inputs, event)
  }
  const firstInRun = !job.hasQueuedFollowUp
  return ingestThreadMessage(
    {
      pending,
      firstInRun,
      onQueued() {
        if (firstInRun) deps.jobs?.set(event.threadTs, { ...job, hasQueuedFollowUp: true })
        completeMention(deps.inputs, event)
      },
      runs: { activeJobId: queueKey },
      isAuthorized: message => authorized(deps, message.userId),
      publisher: deps.publisher,
      botUserId: deps.config.slack.botUserId,
    },
    event,
  )
}

function conversationOf(deps: MentionPipelineDeps, event: SlackMessageEvent, threadTs: string) {
  const source = { channelId: event.channelId, threadTs, authorId: event.userId }
  const proposeMemory = event.userId ? deps.memory?.propose.bind(deps.memory, source) : undefined
  return { ...event, proposeMemory, threadTs, authorId: event.userId, eventTs: event.ts }
}

async function processMention(deps: MentionPipelineDeps, mention: Mention): Promise<void> {
  const { event, threadTs, prompt, reaction } = mention
  const conv = conversationOf(deps, event, threadTs)
  const { proposeMemory } = conv
  if (parseSkillCommand(prompt) !== null) {
    await reaction
    if (await routeCommand(deps, conv, prompt)) return
  }
  if (!isDeterministicCommand(prompt) && isBacklogQuestion(prompt)) {
    await reaction
    deps.logger.info(
      { event: 'triage.decision', outcome: 'backlog', eventId: event.eventId },
      'triage decision',
    )
    const text = await backlogReply(deps, prompt)
    await deps.publisher.publishInThread({ channelId: event.channelId, threadTs, text })
    return
  }

  const outcome = await triageMention({ anthropic: deps.anthropic, logger: deps.logger }, prompt, {
    eventId: event.eventId,
  })

  if (outcome.kind === 'bypass') {
    await reaction
    await routeCommand(deps, conv, prompt)
    return
  }
  if (outcome.kind === 'sandbox-needed' && !outcome.deferOnly && deps.sandbox && event.userId) {
    return runSandbox(
      { ...deps, sandbox: deps.sandbox },
      event,
      { prompt, proposeMemory },
      reaction,
    )
  }

  const text = await replyFor(deps, outcome, conv, prompt)
  await reaction
  await deps.publisher.publishInThread({ channelId: event.channelId, threadTs, text })
}

async function runSandbox(
  { sandbox, inputs, config }: MentionPipelineDeps & { sandbox: SandboxConversationDeps },
  event: SlackMessageEvent,
  { prompt, proposeMemory }: { prompt: string; proposeMemory: ProposeMemory | undefined },
  reaction: Promise<void>,
): Promise<void> {
  try {
    const opened = await openSandboxConversation(
      sandbox,
      {
        channelId: event.channelId,
        repo: config.channel.repo,
        prompt,
        ...(proposeMemory ? { proposeMemory } : {}),
      },
      { channelId: event.channelId, threadTs: replyThreadTs(event) },
      reaction,
    )
    if (opened.ok) await opened.conversation.done
  } catch (error) {
    // The sandbox has already handled this input. Recovery must not start another run.
    inputs.consume(event)
    inputs.complete(event)
    throw error
  }
}
