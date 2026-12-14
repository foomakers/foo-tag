import type { MemoryProposals, ProposeMemory } from '@learnn/execution'
import type { AppConfig, Logger } from '@learnn/shared'
import type { ConnectorStateStore, GitHubBacklogApi, RepoRef, WorkQueue } from '@learnn/connectors'
import {
  authorize,
  isBoundChannel,
  parseSkillCommand,
  presentAnswer,
  presentBudgetBlock,
  presentError,
  presentSandboxNeeded,
  presentMixed,
  presentClarification,
  presentAttachmentsIgnored,
  presentSkillList,
  presentSkillUnavailable,
  presentUnauthorized,
  type AllowlistStore,
  type InputStore,
  type BudgetView,
} from '@learnn/collaboration'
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

export interface MentionPipelineDeps {
  config: AppConfig
  allowlist: Pick<AllowlistStore, 'isAllowed'>
  memory?: MemoryProposals
  inputs: InputStore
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

/** Deterministic `run`/`skills`/`status` handling; true when handled (no triage). */
async function routeCommand(
  deps: MentionPipelineDeps,
  conv: Conversation,
  prompt: string,
): Promise<boolean> {
  const ctx = {
    channelId: conv.channelId,
    threadTs: conv.threadTs,
    repo: deps.config.channel.repo,
    registered: true,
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

/**
 * The mention→triage→reply pipeline: bound-channel gate, input registration
 * (dedup collapses a retry), model-based triage, then route to the existing
 * answer, deferral or configured sandbox. Deterministic commands bypass triage.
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
  const thread = { channelId: event.channelId, threadTs: replyThreadTs(event) }
  if (event.retryRefusal || !authorize(deps.allowlist, event.channelId, event.userId)) {
    return publishRefusal(deps.publisher, { ...thread, text: presentUnauthorized() })
  }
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
  if (event.hasAttachments === true) {
    await reaction
    await deps.publisher.publishInThread({ ...thread, text: presentAttachmentsIgnored() })
  }
  try {
    await processMention(deps, event, thread.threadTs, reaction)
  } catch (error) {
    if (!(error instanceof BudgetRefusal)) throw error
    await reaction
    await deps.publisher.publishInThread({ ...thread, text: presentBudgetBlock(error.block) })
  }
  deps.inputs.consume(event)
  deps.inputs.complete(event)
}

async function processMention(
  deps: MentionPipelineDeps,
  event: SlackMessageEvent,
  threadTs: string,
  reaction: Promise<void>,
): Promise<void> {
  const prompt = stripMention(event.text, deps.config.slack.botUserId)
  const source = { channelId: event.channelId, threadTs, authorId: event.userId }
  const proposeMemory = event.userId ? deps.memory?.propose.bind(deps.memory, source) : undefined
  const conv = {
    ...event,
    proposeMemory,
    threadTs,
    authorId: event.userId,
    eventTs: event.ts,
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
