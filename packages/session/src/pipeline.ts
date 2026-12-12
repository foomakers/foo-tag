import type { SandboxProvider, SkillSet } from '@learnn/execution'
import { openSandboxConversation } from './sandbox-conversation.js'
import type { PilotActivity } from './metrics/activity.js'
import type { SessionTimings } from './metrics/latency.js'
import type { AppConfig, Logger } from '@learnn/shared'
import type { ConnectorStateStore, GitHubBacklogApi, RepoRef, WorkQueue } from '@learnn/connectors'
import {
  isBoundChannel,
  presentUnauthorized,
  type SqliteAllowlistStore,
  parseSkillCommand,
  presentAnswer,
  presentError,
  presentSandboxNeeded,
  presentMixed,
  presentClarification,
  presentAttachmentsIgnored,
  presentSkillList,
  presentSkillUnavailable,
  type InputStore,
  type ProgressSink,
} from '@learnn/collaboration'
import {
  isNote,
  replyThreadTs,
  stripMention,
  type SlackMessageEvent,
  type SlackPublisher,
} from '@learnn/slack'
import { triageMention, isDeterministicCommand, type TriageOutcome } from './triage/index.js'
import {
  readBacklogAnswer,
  isBacklogQuestion,
  parseBacklogQuery,
  type BacklogQuery,
} from './backlog.js'
import {
  SandboxSkillExecutor,
  handleSkillCommand,
  postStatus,
  type SkillCommandDeps,
} from './skills/dispatch.js'
import { generateReply, type AnthropicClient } from './coordinator.js'

export interface MentionPipelineDeps {
  config: AppConfig
  allowlist: Pick<SqliteAllowlistStore, 'isAllowed'>
  inputs: InputStore
  anthropic: AnthropicClient
  publisher: SlackPublisher
  /** Read-only PM-tool connector used to ground backlog answers. */
  backlog: GitHubBacklogApi | ((query: BacklogQuery) => GitHubBacklogApi)
  logger: Logger
  timings?: SessionTimings
  activity?: PilotActivity
  sandbox?: Pick<SkillCommandDeps, 'beginPublication'> & {
    prepare(): Promise<{ provider: SandboxProvider; skills: SkillSet; githubTracker?: boolean }>
    progress: ProgressSink
  }
  /** Connector state + queue read model: `status` reports it and blocks skills on revoked connectors. */
  connectors?: { state: ConnectorStateStore; queue: WorkQueue }
  commands?: Omit<SkillCommandDeps, 'inputs' | 'publisher' | 'botName' | 'logger'>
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
async function backlogReply(deps: MentionPipelineDeps, prompt: string) {
  const query = parseBacklogQuery(prompt)
  return readBacklogAnswer(
    {
      backlog: typeof deps.backlog === 'function' ? deps.backlog(query) : deps.backlog,
      repo: parseRepo(deps.config.channel.repo),
      botName: deps.config.slack.botName,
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
  const result = await generateReply(deps.anthropic, withContext(deps, conv, prompt))
  return result.ok ? result.text : null
}

/** Turn a triage outcome into the thread-reply text (null = post nothing). */
async function replyFor(
  deps: MentionPipelineDeps,
  outcome: Exclude<TriageOutcome, { kind: 'answer' }>,
  conv: Conversation,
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

    case 'mixed': {
      const answer = await answerText(deps, conv, prompt)
      return answer === null ? presentError(botName) : presentMixed(answer, outcome.deferred)
    }
  }
}

async function prepareSandbox(deps: MentionPipelineDeps) {
  try {
    return await deps.sandbox?.prepare()
  } catch {
    deps.logger.warn(
      { event: 'sandbox.unavailable' },
      'sandbox configuration or repository unavailable',
    )
    return undefined
  }
}

async function resolveCommands(
  deps: MentionPipelineDeps,
  event: SlackMessageEvent,
  prompt: string,
) {
  if (deps.commands) return deps.commands
  const command = parseSkillCommand(prompt)
  if (!event.userId || !command || command.kind === 'status') return undefined
  const sandbox = await prepareSandbox(deps)
  if (!sandbox) return undefined
  return {
    skills: sandbox.skills,
    executor: new SandboxSkillExecutor(sandbox.provider),
    beginPublication: deps.sandbox?.beginPublication,
    githubTracker: sandbox.githubTracker,
  }
}

/** Deterministic `run`/`skills`/`status` handling; true when handled (no triage). */
async function routeCommand(
  deps: MentionPipelineDeps,
  event: SlackMessageEvent,
  threadTs: string,
  prompt: string,
): Promise<boolean> {
  const ctx = {
    channelId: event.channelId,
    threadTs,
    repo: deps.config.channel.repo,
    registered: true,
  }
  const commands = await resolveCommands(deps, event, prompt)
  if (commands) {
    return handleSkillCommand(
      {
        ...(deps.connectors ? { connectorState: deps.connectors.state } : {}),
        ...commands,
        timings: deps.timings,
        activity: deps.activity,
        ...(deps.connectors ? { connectors: deps.connectors } : {}),
        inputs: deps.inputs,
        publisher: deps.publisher,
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
        ...(deps.connectors ? { connectors: deps.connectors } : {}),
      },
      ctx,
    )
  } else {
    const text =
      command.kind === 'list' ? presentSkillList([]) : presentSkillUnavailable(command.skill)
    await deps.publisher.publishInThread({ channelId: ctx.channelId, threadTs, text })
  }
  return true
}

/**
 * The mention→triage→reply pipeline: bound-channel gate, input registration
 * (dedup collapses a retry), model-based triage, then route to the existing
 * answer path, configured sandbox or deferral. Deterministic commands bypass triage.
 */
export async function handleMention(
  deps: MentionPipelineDeps,
  event: SlackMessageEvent,
): Promise<void> {
  if (!isBoundChannel(deps.config, event.channelId)) return
  if (isNote(event.text, deps.config.slack.botUserId)) return
  const threadTs = replyThreadTs(event)
  let allowed = false
  try {
    allowed = Boolean(event.userId) && deps.allowlist.isAllowed(event.channelId, event.userId)
  } catch {
    deps.logger.warn({ event: 'allowlist.unavailable' }, 'channel policy unavailable')
  }
  if (!allowed) {
    await deps.publisher.publishInThread({
      channelId: event.channelId,
      threadTs,
      text: presentUnauthorized(),
    })
    return
  }
  const { isNew } = deps.inputs.register({
    teamId: event.teamId,
    channelId: event.channelId,
    eventId: event.eventId,
    threadTs,
    text: event.text,
    authorId: event.userId,
    eventTs: event.ts,
  })
  if (!isNew) return
  deps.activity?.mention(event.eventId)
  deps.inputs.lease(event)
  if (event.hasAttachments === true) {
    await deps.publisher.publishInThread({
      channelId: event.channelId,
      threadTs,
      text: presentAttachmentsIgnored(),
    })
  }
  await Promise.all([processMention(deps, event, threadTs), acknowledge(deps, event)])
  deps.inputs.consume(event)
  deps.inputs.complete(event)
}

async function acknowledge(deps: MentionPipelineDeps, event: SlackMessageEvent): Promise<void> {
  if (!deps.publisher.acknowledgeMention) return
  try {
    await deps.publisher.acknowledgeMention(event.channelId, event.ts)
    deps.timings?.capture(event.eventId, 'reaction', Math.round(Number(event.ts) * 1000))
  } catch {
    deps.logger.warn({ event: 'reaction.unavailable' }, 'mention acknowledgement unavailable')
  }
}

async function processMention(
  deps: MentionPipelineDeps,
  event: SlackMessageEvent,
  threadTs: string,
): Promise<void> {
  const prompt = stripMention(event.text, deps.config.slack.botUserId)
  if (await routeCommand(deps, event, threadTs, prompt)) {
    const kind = parseSkillCommand(prompt)?.kind
    if (kind === 'status' || kind === 'list') deps.activity?.answered(event.eventId)
    return
  }
  if (!isDeterministicCommand(prompt) && isBacklogQuestion(prompt)) {
    deps.logger.info(
      { event: 'triage.decision', outcome: 'backlog', eventId: event.eventId },
      'triage decision',
    )
    const { text, answered } = await backlogReply(deps, prompt)
    await deps.publisher.publishInThread({ channelId: event.channelId, threadTs, text })
    if (answered) deps.activity?.answered(event.eventId)
    return
  }

  await postTriagedReply(deps, event, threadTs, prompt)
}

async function postTriagedReply(
  deps: MentionPipelineDeps,
  event: SlackMessageEvent,
  threadTs: string,
  prompt: string,
): Promise<void> {
  const outcome = await triageMention({ anthropic: deps.anthropic, logger: deps.logger }, prompt, {
    eventId: event.eventId,
  })

  const conv = {
    teamId: event.teamId,
    channelId: event.channelId,
    threadTs,
    eventId: event.eventId,
    authorId: event.userId,
    eventTs: event.ts,
  }
  if (outcome.kind === 'answer') {
    const answer = await answerText(deps, conv, prompt)
    const text = answer === null ? presentError(deps.config.slack.botName) : presentAnswer(answer)
    await deps.publisher.publishInThread({ channelId: event.channelId, threadTs, text })
    if (answer !== null) deps.activity?.answered(event.eventId)
    return
  }
  if (
    outcome.kind === 'sandbox-needed' &&
    !outcome.deferOnly &&
    (await runSandbox(deps, event, prompt))
  )
    return
  const text = await replyFor(deps, outcome, conv, prompt)
  if (text === null) return
  await deps.publisher.publishInThread({ channelId: event.channelId, threadTs, text })
}

async function runSandbox(deps: MentionPipelineDeps, event: SlackMessageEvent, prompt: string) {
  if (!event.userId || !deps.sandbox) return false
  const sandbox = await prepareSandbox(deps)
  if (!sandbox) return false
  const opened = await openSandboxConversation(
    { ...deps, provider: sandbox.provider, progress: deps.sandbox.progress },
    { channelId: event.channelId, repo: deps.config.channel.repo, prompt },
    { channelId: event.channelId, threadTs: replyThreadTs(event) },
  )
  if (opened.ok) await opened.conversation.done
  return true
}
