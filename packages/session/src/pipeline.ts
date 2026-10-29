import { createLogger, type AppConfig, type Logger } from '@learnn/shared'
import type { GitHubBacklogApi, RepoRef } from '@learnn/connectors'
import { isBoundChannel, presentAnswer, presentError, type InputStore } from '@learnn/collaboration'
import {
  replyThreadTs,
  stripMention,
  type SlackMessageEvent,
  type SlackPublisher,
} from '@learnn/slack'
import { triage } from './triage.js'
import { answerBacklog } from './backlog.js'
import { generateReply, type AnthropicClient } from './coordinator.js'

export interface MentionPipelineDeps {
  config: AppConfig
  inputs: InputStore
  anthropic: AnthropicClient
  publisher: SlackPublisher
  /** Read-only PM-tool connector used to ground backlog answers. */
  backlog: GitHubBacklogApi
  /** Logger seam threaded into backlog answers; defaults to the shared pino logger. */
  logger?: Logger
}

/** Parse the bound channel's `owner/name` repo string into a connector ref. */
export function parseRepo(repo: string): RepoRef {
  const slash = repo.indexOf('/')
  if (slash < 0) return { owner: repo, name: '' }
  return { owner: repo.slice(0, slash), name: repo.slice(slash + 1) }
}

async function composeReply(deps: MentionPipelineDeps, prompt: string): Promise<string> {
  const decision = triage({ text: prompt })
  if (decision.kind === 'backlog') {
    return answerBacklog(
      {
        backlog: deps.backlog,
        repo: parseRepo(deps.config.channel.repo),
        botName: deps.config.slack.botName,
        logger: deps.logger ?? createLogger(),
      },
      decision.query,
    )
  }
  const result = await generateReply(deps.anthropic, prompt)
  return result.ok ? presentAnswer(result.text) : presentError(deps.config.slack.botName)
}

/**
 * The mention→reply pipeline: bound-channel gate, input registration (dedup
 * collapses a retry), triage (backlog read vs. direct answer), reply, publish.
 * Invoked by the Slack transport for a first-delivery actionable mention.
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
  const text = await composeReply(deps, prompt)
  await deps.publisher.publishInThread({ channelId: event.channelId, threadTs, text })
}
