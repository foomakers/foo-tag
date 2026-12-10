import type { AppConfig, Logger } from '@learnn/shared'
import type { GitHubBacklogApi, RepoRef } from '@learnn/connectors'
import {
  isBoundChannel,
  presentAnswer,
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
  type InputStore,
} from '@learnn/collaboration'
import { revokeRun, type RunCapabilityStore, type SandboxProvider } from '@learnn/execution'
import {
  replyThreadTs,
  stripMention,
  type SlackMessageEvent,
  type SlackPublisher,
} from '@learnn/slack'
import { triageMention, isDeterministicCommand, type TriageOutcome } from './triage/index.js'
import { answerBacklog, isBacklogQuestion, parseBacklogQuery } from './backlog.js'
import { generateReply, type AnthropicClient } from './coordinator.js'
import { stopJob, resumeJob, resumeStarting, stopStarting, type JobState } from './stop-resume.js'

/** The per-thread job store the pipeline reads/writes to apply `stop`/`resume`. */
export interface JobStore {
  get(threadTs: string): JobState | null
  set(threadTs: string, job: JobState): void
}

export interface MentionPipelineDeps {
  config: AppConfig
  inputs: InputStore
  anthropic: AnthropicClient
  publisher: SlackPublisher
  /** Read-only PM-tool connector used to ground backlog answers. */
  backlog: GitHubBacklogApi
  logger: Logger
  /** Execution capability store; a `stop` revokes the active run through it. */
  execution?: RunCapabilityStore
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

/**
 * Dispatch a thread `stop`/`resume` command from the production pipeline: parse,
 * authorize by Slack user id, then drive session stop/resume with execution's
 * revoke (fail-closed, revoke-first) and post the outcome confirmation. Returns
 * true when the message was a command (handled here, triage bypassed); false
 * when it is not a command or the stop/resume deps are not wired.
 */
async function dispatchThreadCommand(
  deps: MentionPipelineDeps,
  event: SlackMessageEvent,
  prompt: string,
  threadTs: string,
): Promise<boolean> {
  const command = parseThreadCommand(prompt)
  if (command === null) return false
  const { jobs, execution, commandAllowlist } = deps
  if (jobs === undefined || execution === undefined || commandAllowlist === undefined) return false

  const post = (text: string): Promise<void> =>
    deps.publisher.publishInThread({ channelId: event.channelId, threadTs, text })

  // Authorize first: an unauthorized command is side-effect-free (no revoke, no state change).
  if (!isCommandAuthorized(event.userId, commandAllowlist)) {
    await post(presentUnauthorizedCommand())
    return true
  }

  const job = jobs.get(threadTs)
  const ctx: CommandCtx = { jobs, execution, threadTs, post }
  if (command === 'stop') await applyStop(deps, ctx, job)
  else await applyResume(ctx, job)
  return true
}

interface CommandCtx {
  jobs: JobStore
  execution: RunCapabilityStore
  threadTs: string
  post: (text: string) => Promise<void>
}

/** Stop: revoke first (fail-closed), then stop the provider job, then record the block. */
async function applyStop(
  deps: MentionPipelineDeps,
  { jobs, execution, threadTs, post }: CommandCtx,
  job: JobState | null,
): Promise<void> {
  if (job === null) {
    const starting = stopStarting(jobs, threadTs)
    if (starting === null) return post(presentJobClosed())
    return post(starting === 'stopped' ? presentStopConfirmed() : presentAlreadyStopped())
  }
  const botName = deps.config.slack.botName
  const result = await stopJob(job, { revoke: runId => revokeRun(runId, execution) })
  if (result.outcome === 'stopped' && job.jobId !== undefined && deps.provider !== undefined) {
    try {
      await deps.provider.stop(job.jobId)
    } catch (error) {
      deps.logger.error(
        { event: 'sandbox.stop.failed', jobId: job.jobId, err: error },
        'stop failed',
      )
      return post(presentError(botName))
    }
  }
  jobs.set(threadTs, result.job)
  await post(stopReply(result.outcome, botName))
}

async function applyResume(
  { jobs, threadTs, post }: CommandCtx,
  job: JobState | null,
): Promise<void> {
  if (job === null) {
    return post(
      resumeStarting(jobs, threadTs) ? presentResumeConfirmed() : presentNothingToResume(),
    )
  }
  const result = resumeJob(job)
  jobs.set(threadTs, result.job)
  await post(resumeReply(result.outcome))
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

/** Compose the read-only answer for an answerable (or the answerable part of a mixed) request. */
async function answerText(deps: MentionPipelineDeps, prompt: string): Promise<string | null> {
  const result = await generateReply(deps.anthropic, prompt)
  return result.ok ? result.text : null
}

/** Turn a triage outcome into the thread-reply text (null = post nothing). */
async function replyFor(
  deps: MentionPipelineDeps,
  outcome: TriageOutcome,
  prompt: string,
): Promise<string | null> {
  const botName = deps.config.slack.botName
  switch (outcome.kind) {
    case 'bypass':
      return null // deterministic command: handled elsewhere, triage does not reply
    case 'clarify':
      return presentClarification(botName)
    case 'sandbox-needed':
      return presentSandboxNeeded(outcome.deferred)
    case 'notice':
      return presentError(botName)
    case 'answer': {
      const answer = await answerText(deps, prompt)
      return answer === null ? presentError(botName) : presentAnswer(answer)
    }
    case 'mixed': {
      const answer = await answerText(deps, prompt)
      return answer === null ? presentError(botName) : presentMixed(answer, outcome.deferred)
    }
  }
}

/**
 * The mention→triage→reply pipeline: bound-channel gate, input registration
 * (dedup collapses a retry), model-based triage, then route to the existing
 * answer path or a "sandbox needed" deferral. No external write, no sandbox is
 * ever created here (AC-4); deterministic commands bypass triage (AC-3).
 */
export async function handleMention(
  deps: MentionPipelineDeps,
  event: SlackMessageEvent,
): Promise<void> {
  if (!isBoundChannel(deps.config, event.channelId)) return
  const threadTs = replyThreadTs(event)
  const { isNew } = deps.inputs.register({
    teamId: event.teamId,
    channelId: event.channelId,
    eventId: event.eventId,
    threadTs,
    text: event.text,
  })
  if (!isNew) return

  const prompt = stripMention(event.text, deps.config.slack.botUserId)
  if (await dispatchThreadCommand(deps, event, prompt, threadTs)) return
  if (!isDeterministicCommand(prompt) && isBacklogQuestion(prompt)) {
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

  const text = await replyFor(deps, outcome, prompt)
  if (text === null) return
  await deps.publisher.publishInThread({ channelId: event.channelId, threadTs, text })
}
