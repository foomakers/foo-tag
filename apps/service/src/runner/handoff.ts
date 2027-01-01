import { randomUUID } from 'node:crypto'
import {
  threadRunRecorder,
  type ConversationRun,
  type SkillExecutor,
  type SkillRunInvocation,
  type ThreadRunWrites,
} from '@learnn/session'
import type { Logger } from '@learnn/shared'
import type { RunQueue } from './queue.js'
import type { PersonalRequest } from './personal-request.js'
import type { SkillRequest, ThreadRequest } from './request.js'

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

/** Build failures are reported through the install record, never through a thread. */
export const handoffBuild =
  ({ queue, starter }: Pick<HandoffDeps, 'queue' | 'starter'>) =>
  async (id: string): Promise<void> => {
    await starter.start()
    await queue.send({ id, build: 'claude-code' })
  }

/** Starts the instance, then queues the request; false when either failed, with nothing queued. */
async function hand(
  { queue, starter, runs, logger }: HandoffDeps,
  request: ThreadRequest | PersonalRequest,
): Promise<boolean> {
  const { id, teamId = '', threadTs } = request
  const { channelId } =
    'personal' in request ? request.personal : (request.invocation ?? request.conversation)
  const records = threadRunRecorder(runs, logger)
  try {
    await starter.start()
    // Before the send: the runner's own records must come later.
    await records.put({ id, teamId, channelId, threadTs, state: 'queued' })
    await queue.send(request)
    return true
  } catch {
    await records.end(id)
    return false
  }
}

/** Live callbacks never cross the queue. */
function serializable(invocation: SkillRunInvocation): SkillRequest['invocation'] {
  const { proposeMemory, consumeInput, start, ...rest } = invocation
  void [proposeMemory, consumeInput, start]
  return rest
}

/**
 * Worker side of a docker-pi run (ADR-012): the input is claimed here, the instance started and
 * the request queued; nothing runs in Lambda. The runner owns the run, its replies and its
 * state, so the worker reports `stopped` (published silently). The instance starts first: a
 * failed start leaves no request that would run after the user was told it failed.
 */
export function handoffExecutor(deps: HandoffDeps): SkillExecutor {
  const { newId = randomUUID } = deps
  return {
    run: async (invocation, ctx, started) => {
      const { consumeInput, start } = invocation
      const input = consumeInput ? await consumeInput() : invocation.input
      if (input === false) return { status: 'stopped', output: '' }
      const { teamId, threadTs = '' } = ctx ?? {}
      const snapshot = start?.snapshot
      const base = {
        id: newId(),
        threadTs,
        ...(teamId && { teamId }),
        ...(snapshot && { snapshot }),
      }
      const sent = await hand(deps, { ...base, invocation: { ...serializable(invocation), input } })
      if (!sent) return { status: 'failed', output: '', reason: 'open_failed' }
      await started?.()
      return { status: 'stopped', output: '' }
    },
  }
}

/** The same for a request that needs code: the runner opens the sandbox and locks the thread. */
export const handoffConversation =
  (deps: HandoffDeps) =>
  ({
    thread,
    repo,
    prompt,
    patch,
    context,
    before,
    userId,
    snapshot,
    plugins,
  }: ConversationRun): Promise<boolean> => {
    const { teamId, channelId, threadTs } = thread
    const { newId = randomUUID } = deps
    const extra = { ...(userId && { userId }), ...(plugins && { plugins }) }
    const conversation = {
      channelId,
      repo,
      prompt,
      ...(patch && { patch: { name: patch.name, baseCommit: patch.baseCommit } }),
      ...extra,
      ...(context && { context }),
      ...(before && { before }),
    }
    return hand(deps, {
      ...{ id: newId(), teamId, threadTs, conversation },
      ...(snapshot && { snapshot }),
    })
  }

/** Explicit personal request uses the same on-demand instance and at-most-once queue. */
export const handoffPersonal = (deps: HandoffDeps) => (request: PersonalRequest) =>
  hand(deps, request)
