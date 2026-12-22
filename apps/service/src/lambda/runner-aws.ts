/** AWS adapters of the runner handoff ports (ADR-012); the SDK stays under `src/lambda` (ADR-011). */
import {
  EC2Client,
  StartInstancesCommand,
  type StartInstancesCommandOutput,
} from '@aws-sdk/client-ec2'
import {
  DeleteMessageCommand,
  ReceiveMessageCommand,
  SendMessageCommand,
  SQSClient,
} from '@aws-sdk/client-sqs'
import type { DrainMarker } from '../runner/drain.js'
import type { InstanceStarter } from '../runner/handoff.js'
import type { Received, RunQueue } from '../runner/queue.js'
import { decodeRequest, encodeRequest } from '../runner/request.js'

const START_RETRIES = 24
const START_RETRY_MS = 5_000

/** A start that found the instance `running` while the runner is draining did nothing: retry. */
async function drainingNoop(
  out: StartInstancesCommandOutput | undefined,
  marker?: DrainMarker,
): Promise<boolean> {
  const before = out?.StartingInstances?.[0]?.PreviousState?.Name
  return before === 'running' && !!marker && (await marker.isSet())
}

/**
 * `StartInstances` succeeds on a running/pending instance; `IncorrectInstanceState` means it is
 * stopping (idle power-off in flight): wait for `stopped`, then start again. EC2 still reports
 * `running` while the guest halts, so a start that was a no-op on `running` is repeated while the
 * runner's draining marker is set, until it really starts (`stopped` before) or a boot clears it.
 */
export function ec2Starter(
  instanceId: string,
  client: EC2Client = new EC2Client({}),
  sleep: (ms: number) => Promise<void> = ms => new Promise(r => setTimeout(r, ms)),
  marker?: DrainMarker,
): InstanceStarter {
  return {
    start: async () => {
      for (let attempt = 0; ; attempt++) {
        try {
          const out = await client.send(new StartInstancesCommand({ InstanceIds: [instanceId] }))
          if (!(await drainingNoop(out, marker))) return
        } catch (error) {
          if ((error as { name?: string }).name !== 'IncorrectInstanceState') throw error
        }
        if (attempt >= START_RETRIES) throw new Error('runner instance did not stop for restart')
        await sleep(START_RETRY_MS)
      }
    },
  }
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
