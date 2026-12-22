import { randomUUID } from 'node:crypto'
import {
  EC2Client,
  StartInstancesCommand,
  type StartInstancesCommandOutput,
} from '@aws-sdk/client-ec2'
import type { SkillExecutor } from '@learnn/session'
import type { DrainMarker } from './drain.js'
import type { RunQueue } from './queue.js'

/** Starts the runner instance; resolves when it is running or already starting. */
export interface InstanceStarter {
  start(): Promise<void>
}

const START_RETRIES = 24
const START_RETRY_MS = 5_000

/**
 * `StartInstances` succeeds on a running/pending instance; `IncorrectInstanceState` means it is
 * stopping (idle power-off in flight): wait for `stopped`, then start again. EC2 still reports
 * `running` while the guest halts, so a start that was a no-op on `running` is repeated while the
 * runner's draining marker is set, until it really starts (`stopped` before) or a boot clears it.
 */
/** A start that found the instance `running` while the runner is draining did nothing: retry. */
async function drainingNoop(
  out: StartInstancesCommandOutput | undefined,
  marker?: DrainMarker,
): Promise<boolean> {
  const before = out?.StartingInstances?.[0]?.PreviousState?.Name
  return before === 'running' && !!marker && (await marker.isSet())
}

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

export interface HandoffDeps {
  queue: RunQueue
  starter: InstanceStarter
  newId?: () => string
}

/**
 * Worker side of a docker-pi run (ADR-012): the input is claimed here, the instance started and
 * the request queued; nothing runs in Lambda. The runner owns the run, its replies and its
 * state, so the worker reports `stopped` (published silently). The instance starts first: a
 * failed start leaves no request that would run after the user was told it failed.
 */
export function handoffExecutor({
  queue,
  starter,
  newId = randomUUID,
}: HandoffDeps): SkillExecutor {
  return {
    run: async (invocation, ctx, started) => {
      const { consumeInput, ...live } = invocation
      const { proposeMemory, ...rest } = live
      void proposeMemory
      const input = consumeInput ? await consumeInput() : rest.input
      if (input === false) return { status: 'stopped', output: '' }
      const teamId = (ctx as { teamId?: string } | undefined)?.teamId
      try {
        await starter.start()
        await queue.send({
          id: newId(),
          threadTs: ctx?.threadTs ?? '',
          ...(teamId ? { teamId } : {}),
          invocation: { ...rest, input },
        })
      } catch {
        return { status: 'failed', output: '', reason: 'open_failed' }
      }
      await started?.()
      return { status: 'stopped', output: '' }
    },
  }
}
