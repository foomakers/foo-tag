import type { AppConfig, Logger } from '@learnn/shared'
import type { GitHubBacklogApi, RepoRef } from '@learnn/connectors'
import {
  isBoundChannel,
  presentAnswer,
  presentError,
  presentSandboxNeeded,
  presentMixed,
  presentClarification,
  type InputStore,
} from '@learnn/collaboration'
import {
  replyThreadTs,
  stripMention,
  type SlackMessageEvent,
  type SlackPublisher,
} from '@learnn/slack'
import { openSandboxConversation, type SandboxConversationDeps } from './sandbox-conversation.js'
import { triageMention, isDeterministicCommand, type TriageOutcome } from './triage/index.js'
import { answerBacklog, isBacklogQuestion, parseBacklogQuery } from './backlog.js'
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
      return null // deterministic command: handled elsewhere, triage does not reply
    case 'clarify':
      return presentClarification(botName)
    case 'sandbox-needed':
      return sandboxReply(deps, outcome, prompt, mention)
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
 * answer path, a deferral, or the configured sandbox conversation.
 */
export async function handleMention(
  deps: MentionPipelineDeps,
  event: SlackMessageEvent,
  onRegistered?: () => void | Promise<void>,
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
  const reaction = Promise.resolve(onRegistered?.())

  const prompt = stripMention(event.text, deps.config.slack.botUserId)
  if (!isDeterministicCommand(prompt) && isBacklogQuestion(prompt)) {
    deps.logger.info(
      { event: 'triage.decision', outcome: 'backlog', eventId: event.eventId },
      'triage decision',
    )
    const text = await backlogReply(deps, prompt)
    await reaction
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
