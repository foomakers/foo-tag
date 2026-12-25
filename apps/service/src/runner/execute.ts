import { presentAnswer, presentError } from '@learnn/collaboration'
import {
  jobKey,
  threadRunRecorder,
  type SkillCommandContext,
  type ThreadRunWrites,
} from '@learnn/session'
import type { Logger } from '@learnn/shared'
import type { ConversationPublisher } from '@learnn/shared'
import type { SkillRuntime } from '../skills.js'
import type { RunRequest } from './request.js'
import type { StopTarget } from './stop.js'

type RunScope = Pick<SkillCommandContext, 'jobs' | 'pending' | 'execution'>

export interface ExecuteDeps {
  runtimeFor: (channelId: string, repo: string) => SkillRuntime
  /** The core's thread controls: its job store names the container a stop must reach. */
  scope: RunScope & {
    jobs: NonNullable<RunScope['jobs']>
  }
  provider: { stop: (jobId: string, channelId: string) => Promise<void> }
  publisher: Pick<ConversationPublisher, 'publishInThread'>
  botName: string
  /** Shows the thread as running until the request ends. */
  runs: ThreadRunWrites
  logger?: Logger
}

/**
 * Runs one request on this host: the docker-pi executor (one container per job), then the
 * result in the thread exactly as the single-process host publishes it.
 */
export async function executeRequest(deps: ExecuteDeps, request: RunRequest): Promise<void> {
  const { id, teamId = '', threadTs, invocation } = request
  const records = threadRunRecorder(deps.runs, deps.logger)
  await records.put({ id, teamId, channelId: invocation.channelId, threadTs, state: 'running' })
  try {
    await runRequest(deps, request)
  } finally {
    await records.end(id)
  }
}

async function runRequest(deps: ExecuteDeps, request: RunRequest): Promise<void> {
  const { invocation, threadTs, teamId } = request
  const { channelId, repo } = invocation
  const runtime = deps.runtimeFor(channelId, repo)
  const post = (text: string) => deps.publisher.publishInThread({ channelId, threadTs, text })
  const ctx = {
    channelId,
    threadTs,
    repo,
    ...(teamId ? { teamId } : {}),
    ...deps.scope,
  } as SkillCommandContext
  let result
  try {
    result = await runtime.executor.run(invocation, ctx)
  } catch (error) {
    deps.logger?.error({ err: error, requestId: request.id }, 'runner run failed')
    return post(presentError(deps.botName))
  }
  if (result.status === 'stopped') return
  if (result.status === 'failed')
    return post(
      result.reason === 'open_failed'
        ? "I couldn't start the skill session. Please try again."
        : presentError(deps.botName),
    )
  if (runtime.publishSkill && result.jobId)
    return runtime.publishSkill(ctx, invocation, result.jobId, result.output)
  await post(
    result.output.trim() === '' ? presentError(deps.botName) : presentAnswer(result.output),
  )
}

/** Stops the container serving the thread; a thread with no run here is a no-op. */
export async function stopRun(deps: ExecuteDeps, target: StopTarget) {
  const jobId = deps.scope.jobs.get(jobKey(target))?.jobId
  if (jobId) await deps.provider.stop(jobId, target.channelId)
}
