import { randomUUID } from 'node:crypto'
import { threadRunRecorder, type SkillExecutor, type ThreadRunWrites } from '@learnn/session'
import type { Logger } from '@learnn/shared'
import type { RunQueue } from './queue.js'

/** Starts the runner instance; resolves when it is running or already starting. */
export interface InstanceStarter {
  start(): Promise<void>
}

export interface HandoffDeps {
  queue: RunQueue
  starter: InstanceStarter
  newId?: () => string
  /** Shows the thread as queued until the runner takes the request. */
  runs: ThreadRunWrites
  logger?: Logger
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
  runs,
  logger,
}: HandoffDeps): SkillExecutor {
  const records = threadRunRecorder(runs, logger)
  return {
    run: async (invocation, ctx, started) => {
      const { consumeInput, ...live } = invocation
      const { proposeMemory, ...rest } = live
      void proposeMemory
      const input = consumeInput ? await consumeInput() : rest.input
      if (input === false) return { status: 'stopped', output: '' }
      const teamId = ctx?.teamId
      const threadTs = ctx?.threadTs ?? ''
      const id = newId()
      try {
        await starter.start()
        // Before the send: the runner's own records must come later.
        await records.put({
          id,
          teamId: teamId ?? '',
          channelId: rest.channelId,
          threadTs,
          state: 'queued',
        })
        await queue.send({
          id,
          threadTs,
          ...(teamId ? { teamId } : {}),
          invocation: { ...rest, input },
        })
      } catch {
        await records.end(id)
        return { status: 'failed', output: '', reason: 'open_failed' }
      }
      await started?.()
      return { status: 'stopped', output: '' }
    },
  }
}
