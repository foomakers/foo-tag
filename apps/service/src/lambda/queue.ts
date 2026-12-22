import { SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs'
import type { ChannelAnswer, ChannelChange, ChannelMessage } from '@learnn/shared'

/** What the ingress queues for the worker: one normalized input per message. */
export type QueueMessage =
  | { kind: 'message'; source: 'app_mention' | 'thread_reply'; message: ChannelMessage }
  | { kind: 'change'; change: ChannelChange }
  | { kind: 'answer'; answer: ChannelAnswer }

export interface QueueEnvelope {
  message: QueueMessage
  /** SQS FIFO group: the conversation, so a thread is served in order and one at a time. */
  groupId: string
  /** SQS FIFO dedup id (5-minute window): the Slack event id. */
  deduplicationId: string
}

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
