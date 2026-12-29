import { SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs'
import { randomUUID } from 'node:crypto'
import type { LinkConfirmation, TuneSave } from '@learnn/collaboration'
import {
  conversationKey,
  type ChannelAnswer,
  type ChannelChange,
  type ChannelMessage,
} from '@learnn/shared'
import type { BuildRequest } from '../runner/request.js'

/** What the ingress queues for the worker: one normalized input per message. */
export type QueueMessage =
  | ({ kind: 'agent-build' } & BuildRequest)
  | { kind: 'message'; source: 'app_mention' | 'thread_reply'; message: ChannelMessage }
  | { kind: 'change'; change: ChannelChange }
  | { kind: 'answer'; answer: ChannelAnswer }
  /** A managed-agents run that outlived its invocation: the nth hand-over of `runId`. */
  | { kind: 'continue'; message: ChannelMessage; runId: string; n: number }
  /** The console redeemed a link: the worker asks its chat user to confirm, in the thread. */
  | { kind: 'link-confirmation'; confirmation: LinkConfirmation }
  /** The console accepted a Tune save: the worker checks it again, applies and notes it. */
  | { kind: 'tune'; save: TuneSave }
  /** The console pinned a marketplace or switched a plugin on: its skills go to the Skills API. */
  | { kind: 'plugin-sync'; repo: string }

/** SQS FIFO group of a conversation: its messages are served in order, one at a time. */
export function conversationGroup(
  m: Pick<ChannelMessage, 'teamId' | 'channelId' | 'ts' | 'threadTs'>,
): string {
  const k = conversationKey(m)
  return `${k.workspace}:${k.channel}:${k.thread}`
}

export interface QueueEnvelope {
  message: QueueMessage
  /** SQS FIFO group: the conversation, so a thread is served in order and one at a time. */
  groupId: string
  /** SQS FIFO dedup id (5-minute window): the Slack event id. */
  deduplicationId: string
}

/** One group per marketplace: two syncs never create the same custom skill twice. */
export const pluginSync = (repo: string): QueueEnvelope => ({
  message: { kind: 'plugin-sync', repo },
  groupId: `marketplace:${repo.toLowerCase()}`,
  deduplicationId: randomUUID(),
})

export interface Queue {
  send(envelope: QueueEnvelope): Promise<void>
}

export function sqsQueue(url: string, client: SQSClient = new SQSClient({})): Queue {
  return {
    send: async ({ message, groupId, deduplicationId }) => {
      await client.send(
        new SendMessageCommand({
          QueueUrl: url,
          MessageBody: JSON.stringify(message),
          MessageGroupId: groupId,
          MessageDeduplicationId: deduplicationId,
        }),
      )
    },
  }
}
