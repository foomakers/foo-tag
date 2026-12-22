import {
  DeleteMessageCommand,
  ReceiveMessageCommand,
  SendMessageCommand,
  SQSClient,
} from '@aws-sdk/client-sqs'
import { decodeRequest, encodeRequest, type RunRequest } from './request.js'

export interface Received {
  request: RunRequest
  /** Opaque handle for {@link RunQueue.delete}. */
  receipt: string
}

/** Handoff queue between the worker (producer) and the runner (consumer). */
export interface RunQueue {
  send(request: RunRequest): Promise<void>
  /** Long poll: resolves with up to `max` requests, or none after `waitSeconds`. */
  receive(max: number, waitSeconds: number): Promise<Received[]>
  delete(receipt: string): Promise<void>
}

export function sqsRunQueue(url: string, client: SQSClient = new SQSClient({})): RunQueue {
  return {
    send: async request => {
      await client.send(
        new SendMessageCommand({ QueueUrl: url, MessageBody: encodeRequest(request) }),
      )
    },
    receive: async (max, waitSeconds) => {
      const out = await client.send(
        new ReceiveMessageCommand({
          QueueUrl: url,
          MaxNumberOfMessages: Math.min(max, 10),
          WaitTimeSeconds: waitSeconds,
        }),
      )
      const received: Received[] = []
      for (const m of out.Messages ?? []) {
        const receipt = m.ReceiptHandle ?? ''
        try {
          received.push({ request: decodeRequest(m.Body ?? ''), receipt })
        } catch {
          // Poison message: drop it so it neither blocks the batch nor cycles to the DLQ.
          await client.send(new DeleteMessageCommand({ QueueUrl: url, ReceiptHandle: receipt }))
        }
      }
      return received
    },
    delete: async receipt => {
      await client.send(new DeleteMessageCommand({ QueueUrl: url, ReceiptHandle: receipt }))
    },
  }
}

/** In-memory double: a received message stays queued until deleted (like SQS visibility). */
export class InMemoryRunQueue implements RunQueue {
  private readonly items: { request: RunRequest; receipt: string; inFlight: boolean }[] = []
  private seq = 0

  async send(request: RunRequest): Promise<void> {
    this.items.push({ request, receipt: `r${++this.seq}`, inFlight: false })
  }

  async receive(max: number): Promise<Received[]> {
    await new Promise(resolve => setImmediate(resolve)) // a poll yields, as a real long poll does
    const ready = this.items.filter(i => !i.inFlight).slice(0, max)
    for (const item of ready) item.inFlight = true
    return ready.map(({ request, receipt }) => ({ request, receipt }))
  }

  async delete(receipt: string): Promise<void> {
    const at = this.items.findIndex(i => i.receipt === receipt)
    if (at >= 0) this.items.splice(at, 1)
  }

  /** Makes every received, undeleted message visible again (redelivery). */
  redeliver(): void {
    for (const item of this.items) item.inFlight = false
  }

  get size(): number {
    return this.items.length
  }
}
