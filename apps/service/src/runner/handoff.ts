import { randomUUID } from 'node:crypto'
import { EC2Client, StartInstancesCommand } from '@aws-sdk/client-ec2'
import type { SkillExecutor } from '@learnn/session'
import type { RunQueue } from './queue.js'

/** Starts the runner instance; resolves when it is running or already starting. */
export interface InstanceStarter {
  start(): Promise<void>
}

export function ec2Starter(
  instanceId: string,
  client: EC2Client = new EC2Client({}),
): InstanceStarter {
  return {
    start: async () => {
      try {
        await client.send(new StartInstancesCommand({ InstanceIds: [instanceId] }))
      } catch (error) {
        // Already running (or pending): the request is only queued, no second instance exists.
        if ((error as { name?: string }).name !== 'IncorrectInstanceState') throw error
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
