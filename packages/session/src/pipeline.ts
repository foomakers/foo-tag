import type { AppConfig, Logger } from '@learnn/shared'
import type { ConnectorStateStore, GitHubBacklogApi, RepoRef, WorkQueue } from '@learnn/connectors'
import {
  isBoundChannel,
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
} from '@learnn/collaboration'
import {
  isNote,
  replyThreadTs,
  stripMention,
  type SlackMessageEvent,
  type SlackPublisher,
} from '@learnn/slack'
import { openSandboxConversation, type SandboxConversationDeps } from './sandbox-conversation.js'
import { triageMention, isDeterministicCommand, type TriageOutcome } from './triage/index.js'
import { answerBacklog, isBacklogQuestion, parseBacklogQuery } from './backlog.js'
import { handleSkillCommand, postStatus, type SkillCommandDeps } from './skills/dispatch.js'
import { generateReply, type AnthropicClient } from './coordinator.js'

export interface MentionPipelineDeps {
  config: AppConfig
  inputs: InputStore
  anthropic: AnthropicClient
  publisher: SlackPublisher
  /** Read-only PM-tool connector used to ground backlog answers. */
  backlog: GitHubBacklogApi
  sandbox?: SandboxConversationDeps
  logger: Logger
  /** Connector state + queue read model: `status` reports it and blocks skills on revoked connectors. */
  connectors?: { state: ConnectorStateStore; queue: WorkQueue }
  /** Optional skill executor. Unwired commands still receive a thread reply. */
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
  event: SlackMessageEvent,
  prompt: string,
): Promise<string | null> {
  const conv = {
    teamId: event.teamId,
    channelId: event.channelId,
    threadTs: replyThreadTs(event),
    eventId: event.eventId,
    authorId: event.userId,
    eventTs: event.ts,
  }
  const result = await generateReply(deps.anthropic, withContext(deps, conv, prompt))
  return result.ok ? result.text : null
}

interface RegisteredMention {
  event: SlackMessageEvent
  reaction: Promise<void>
}

async function sandboxReply(
  deps: MentionPipelineDeps,
  outcome: Extract<TriageOutcome, { kind: 'sandbox-needed' }>,
  prompt: string,
  { event, reaction }: RegisteredMention,
): Promise<string | null> {
  if (deps.sandbox && !outcome.deferOnly && event.userId) {
    const conversation = await openSandboxConversation(
      deps.sandbox,
      { channelId: event.channelId, repo: deps.config.channel.repo, prompt },
      { channelId: event.channelId, threadTs: replyThreadTs(event) },
      reaction,
    )
    if (conversation.ok) await conversation.conversation.done
    return null
  }

  return presentSandboxNeeded(outcome.deferred)
}

/** Turn a triage outcome into the thread-reply text (null = post nothing). */
async function replyFor(
  deps: MentionPipelineDeps,
  outcome: TriageOutcome,
  prompt: string,
  mention: RegisteredMention,
): Promise<string | null> {
  const botName = deps.config.slack.botName
  switch (outcome.kind) {
    case 'bypass':
      await mention.reaction
      await routeCommand(deps, mention.event, replyThreadTs(mention.event), prompt)
      return null
    case 'clarify':
      return presentClarification(botName)
    case 'sandbox-needed':
      return sandboxReply(deps, outcome, prompt, mention)
    case 'notice':
      return presentError(botName)
    case 'answer': {
      const answer = await answerText(deps, mention.event, prompt)
      return answer === null ? presentError(botName) : presentAnswer(answer)
    }
    case 'mixed': {
      const answer = await answerText(deps, mention.event, prompt)
      return answer === null ? presentError(botName) : presentMixed(answer, outcome.deferred)
    }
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
  if (deps.commands !== undefined) {
    return handleSkillCommand(
      {
        ...(deps.connectors ? { connectorState: deps.connectors.state } : {}),
        ...deps.commands,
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
 * answer path, a deferral, or the configured sandbox conversation.
 */
export async function handleMention(
  deps: MentionPipelineDeps,
  event: SlackMessageEvent,
  onRegistered?: () => void | Promise<void>,
): Promise<void> {
  if (!isBoundChannel(deps.config, event.channelId)) return
  if (isNote(event.text, deps.config.slack.botUserId)) return
  const threadTs = replyThreadTs(event)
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
  const reaction = Promise.resolve(onRegistered?.())
  deps.inputs.lease(event)
  if (event.hasAttachments === true) {
    await reaction
    await deps.publisher.publishInThread({
      channelId: event.channelId,
      threadTs,
      text: presentAttachmentsIgnored(),
    })
  }
  await processMention(deps, { event, reaction }, threadTs)
  deps.inputs.consume(event)
  deps.inputs.complete(event)
}

async function processMention(
  deps: MentionPipelineDeps,
  { event, reaction }: RegisteredMention,
  threadTs: string,
): Promise<void> {
  const prompt = stripMention(event.text, deps.config.slack.botUserId)
  if (!isDeterministicCommand(prompt) && isBacklogQuestion(prompt)) {
    deps.logger.info(
      { event: 'triage.decision', outcome: 'backlog', eventId: event.eventId },
      'triage decision',
    )
    await reaction // The connector may publish an outage notice during the lookup.
    const text = await backlogReply(deps, prompt)
    await deps.publisher.publishInThread({ channelId: event.channelId, threadTs, text })
    return
  }

  const outcome = await triageMention({ anthropic: deps.anthropic, logger: deps.logger }, prompt, {
    eventId: event.eventId,
  })

  const text = await replyFor(deps, outcome, prompt, { event, reaction })
  if (text === null) return
  await reaction
  await deps.publisher.publishInThread({ channelId: event.channelId, threadTs, text })
}
