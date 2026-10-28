import type { AppConfig } from '@learnn/shared'
import { isBoundChannel, presentAnswer, presentError, type InputStore } from '@learnn/collaboration'
import {
  replyThreadTs,
  stripMention,
  type SlackMessageEvent,
  type SlackPublisher,
} from '@learnn/slack'
import { triage } from './triage.js'
import { generateReply, type AnthropicClient } from './coordinator.js'

export interface MentionPipelineDeps {
  config: AppConfig
  inputs: InputStore
  anthropic: AnthropicClient
  publisher: SlackPublisher
}

async function replyInThread(
  deps: MentionPipelineDeps,
  event: SlackMessageEvent,
  threadTs: string,
): Promise<void> {
  const prompt = stripMention(event.text, deps.config.slack.botUserId)
  const result = await generateReply(deps.anthropic, prompt)
  const text = result.ok ? presentAnswer(result.text) : presentError(deps.config.slack.botName)
  await deps.publisher.publishInThread({ channelId: event.channelId, threadTs, text })
}

/**
 * The mention→reply pipeline: bound-channel gate, input registration (dedup
 * collapses a retry), triage, Anthropic reply (or an in-thread error), publish.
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
  if (triage({ text: event.text }).kind !== 'answer') return
  await replyInThread(deps, event, threadTs)
}
