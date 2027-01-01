import {
  presentAnswer,
  presentError,
  presentRepositoryLocked,
  presentRepositoryNotAllowed,
  presentSandboxLocked,
  presentStartRefused,
  presentUncertainOperations,
} from '@learnn/collaboration'
import { isClaudeCodeActive } from '@learnn/execution'
import {
  jobKey,
  threadRunRecorder,
  type ConversationRun,
  type SkillCommandContext,
  type SkillRunResult,
  type ThreadRunWrites,
} from '@learnn/session'
import {
  sandboxProviderOf,
  type AgentStore,
  type ConversationPublisher,
  type Logger,
  type ThreadKey,
  type ThreadSettingsStore,
} from '@learnn/shared'
import type { ChannelRepositoriesReader } from '../repositories.js'
import type { SkillRuntime } from '../skills.js'
import type { ConversationRequest, RunRequest, SkillRequest } from './request.js'
import type { PersonalControllerPort } from './personal-execute.js'
import type { StopTarget } from './stop.js'

type RunScope = Pick<SkillCommandContext, 'jobs' | 'pending' | 'execution'>

export interface ExecuteDeps {
  agents: Pick<AgentStore, 'getAgent'>
  buildAgent: (attemptId: string) => Promise<void>
  repositories: ChannelRepositoriesReader
  threads: Pick<ThreadSettingsStore, 'getThreadSettings'>
  runtimeFor: (channelId: string, repo: string) => SkillRuntime
  /** The core's thread controls: its job store names the container a stop must reach. */
  scope: RunScope & {
    jobs: NonNullable<RunScope['jobs']>
  }
  /** Runs a conversation to its end: its sandbox, its progress message and the locks of its thread. */
  converse: (run: ConversationRun) => Promise<void>
  provider: {
    stop: (jobId: string, channelId: string) => Promise<void>
    stopWaiting?: (key: string) => Promise<void>
  }
  publisher: Pick<ConversationPublisher, 'publishInThread'>
  botName: string
  /** Shows the thread as running until the request ends. */
  runs: ThreadRunWrites
  logger?: Logger
  /** Only an independently approved deployment registers this broker. */
  personal?: PersonalControllerPort
  personalOnly?: (teamId: string, channelId: string) => boolean
}

async function sandboxLockRefusal(
  threads: ExecuteDeps['threads'],
  thread: ThreadKey,
  { repo, patch }: Pick<ConversationRun, 'repo' | 'patch'>,
  snapshot: SkillRequest['snapshot'],
) {
  const {
    repo: lockedRepo,
    repoLocked,
    lockedAgent,
    environmentId,
  } = await threads.getThreadSettings(thread)
  if ((repoLocked || (patch && lockedRepo)) && lockedRepo !== repo)
    return presentRepositoryLocked(lockedRepo ?? '')
  if (!lockedAgent) return
  if (
    sandboxProviderOf[lockedAgent] !== 'docker-pi' ||
    !sameEnvironment(snapshot, lockedAgent, environmentId)
  )
    return presentSandboxLocked(environmentId ? { environment: environmentId } : {})
  return undefined
}

const sameEnvironment = (
  snapshot: SkillRequest['snapshot'],
  agent: string,
  environmentId?: string,
) => snapshot?.agent === agent && snapshot.environmentId === environmentId

async function agentRefusal(agents: ExecuteDeps['agents'], snapshot: SkillRequest['snapshot']) {
  if (!snapshot || snapshot.agent === 'pi') return
  if (snapshot.agent === 'claude-code' && (await isClaudeCodeActive(agents))) return
  return presentStartRefused({
    environment: snapshot.environmentId,
    field: 'agent',
    value: snapshot.agent,
    allowed: [],
  })
}

async function startRefusal(
  deps: ExecuteDeps,
  thread: ThreadKey,
  work: Pick<ConversationRun, 'repo' | 'patch'>,
  snapshot: SkillRequest['snapshot'],
) {
  const { allowed } = await deps.repositories(thread.channelId)
  if (!allowed.includes(work.repo)) return presentRepositoryNotAllowed(work.repo, allowed)
  return (
    (await sandboxLockRefusal(deps.threads, thread, work, snapshot)) ??
    agentRefusal(deps.agents, snapshot)
  )
}

function conversationRun(
  thread: ThreadKey,
  { conversation, snapshot }: ConversationRequest,
): ConversationRun {
  const { repo, prompt, context, before, userId, plugins, patch } = conversation
  return {
    thread,
    repo,
    prompt,
    snapshot,
    ...(patch && { patch }),
    ...(userId && { userId }),
    ...(plugins && { plugins }),
    ...(before && { before }),
    ...(context && { context }),
  }
}

/**
 * Runs one request on this host: the docker-pi executor, then the
 * result in the thread exactly as the single-process host publishes it.
 */
export async function executeRequest(deps: ExecuteDeps, request: RunRequest): Promise<void> {
  if ('build' in request) return deps.buildAgent(request.id)
  if ('personal' in request) return executePersonal(deps, request)
  const { id, teamId = '', threadTs, invocation, conversation, snapshot } = request
  const { channelId } = invocation ?? conversation
  const thread = { teamId, channelId, threadTs }
  const post = (text: string) => deps.publisher.publishInThread({ channelId, threadTs, text })
  const records = threadRunRecorder(deps.runs, deps.logger)
  try {
    if (deps.personalOnly?.(teamId, channelId))
      return await post('This channel requires an explicit personal provider. No paid fallback.')
    await records.put({ ...thread, id, state: 'running' })
    const refusal = await startRefusal(deps, thread, invocation ?? conversation, snapshot)
    if (refusal) return await post(refusal)
    if (invocation) await runSkill(deps, request)
    else await deps.converse(conversationRun(thread, request))
  } finally {
    await records.end(id)
  }
}

async function executePersonal(
  deps: ExecuteDeps,
  request: import('./personal-request.js').PersonalRequest,
) {
  const {
    id,
    teamId,
    threadTs,
    personal: { channelId },
  } = request
  const records = threadRunRecorder(deps.runs, deps.logger)
  deps.personal?.reserve(request)
  await records.put({ id, teamId, channelId, threadTs, state: 'running' })
  try {
    const text = deps.personal
      ? await deps.personal
          .execute(request)
          .catch(
            () => 'Personal broker disconnected; verify workspace and cleanup before retrying.',
          )
      : 'Personal subscription unavailable. No paid fallback.'
    await deps.publisher.publishInThread({ channelId, threadTs, text })
  } finally {
    await records.end(id)
  }
}

async function runSkill(deps: ExecuteDeps, request: SkillRequest): Promise<void> {
  const { threadTs, teamId, snapshot } = request
  const invocation = {
    ...request.invocation,
    ...(snapshot && { start: { ok: true, provider: 'docker-pi', snapshot } as const }),
  }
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
  const postResult = async (result: SkillRunResult) => {
    if (result.status === 'stopped') return
    if (result.status === 'failed') return post(failure(result, deps.botName))
    if (runtime.publishSkill && result.jobId)
      return runtime.publishSkill(ctx, invocation, result.jobId, result.output)
    await post(
      result.output.trim() === '' ? presentError(deps.botName) : presentAnswer(result.output),
    )
  }
  let result
  try {
    result = await runtime.executor.run(invocation, ctx)
  } catch (error) {
    deps.logger?.error({ err: error, requestId: request.id }, 'runner run failed')
    return post(presentError(deps.botName))
  }
  try {
    await postResult(result)
  } finally {
    if (result.uncertain) await post(presentUncertainOperations(result.uncertain))
  }
}

const failure = ({ notice, reason }: SkillRunResult, botName: string): string => {
  const unopened = "I couldn't start the skill session. Please try again."
  return notice ?? (reason === 'open_failed' ? unopened : presentError(botName))
}

/** Stops the container serving the thread; a thread with no run here is a no-op. */
export async function stopRun(deps: ExecuteDeps, target: StopTarget) {
  await deps.personal?.stop(target)
  const key = jobKey(target)
  const { jobId, activeRunId } = deps.scope.jobs.get(key) ?? {}
  // A skill can own the latest job while the conversation's container waits.
  await deps.provider.stopWaiting?.(key)
  if (jobId && activeRunId !== null) await deps.provider.stop(jobId, target.channelId)
}
