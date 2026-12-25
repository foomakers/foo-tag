import { randomUUID } from 'node:crypto'
import type { AgentItem, AgentStore } from '@learnn/shared'
import type { DockerBuildRuntime } from '../docker-pi/docker-lifecycle.js'
import { dockerAgents } from './catalogue.js'

const id = 'claude-code'
const { image, dockerfile, command, version } = dockerAgents[id]
const agent = { id, image, default: false } as const
type Installing = Extract<AgentItem, { state: 'installing' }>
type Dispatch = (id: string) => Promise<void>
export type BuildTarget = { runtime: DockerBuildRuntime } | { dispatch: Dispatch }
const failures = {
  dispatch: 'Runner dispatch failed',
  build: 'Image build failed',
  version: 'Version check failed',
}

/** Only catalogue metadata and the failed step leave the service. */
export async function listAgents(store: Pick<AgentStore, 'getAgent'>) {
  const current = await store.getAgent(id)
  const failed = current?.state === 'failed'
  const reason =
    failed && Object.values(failures).includes(current.reason) ? current.reason : failures.build
  return [
    { id: 'pi', version: dockerAgents.pi.version, default: true, state: 'active' },
    {
      id,
      version,
      default: false,
      state: current?.state ?? 'off',
      ...(current?.state === 'active' && current.image !== image && { outdated: true }),
      ...(failed && { reason }),
    },
  ]
}

/** An active record from an older release cannot authorize a different image. */
export async function isClaudeCodeActive(store: Pick<AgentStore, 'getAgent'>) {
  const current = await store.getAgent(id)
  return current?.id === id && current.state === 'active' && current.image === image
}

/** Only the winner of the conditional write may start a build. */
export async function installAgent(
  store: AgentStore,
  name: AgentItem['id'],
  target: BuildTarget,
  from?: 'off' | 'failed',
) {
  if (name !== id) return false
  const current = await store.getAgent(id)
  const allowed: AgentItem['state'][] = from ? [from] : ['off', 'failed']
  if (!allowed.includes(current?.state ?? 'off')) return false
  if ('runtime' in target) await target.runtime.ping()
  const attempt: Installing = { ...agent, state: 'installing', attemptId: randomUUID() }
  if (!(await store.putAgent(attempt, current))) return false
  if ('runtime' in target) await build(store, attempt, target.runtime)
  else await dispatchBuild(store, attempt, target.dispatch)
  return true
}

async function dispatchBuild(store: AgentStore, attempt: Installing, dispatch: Dispatch) {
  try {
    await dispatch(attempt.attemptId)
  } catch {
    await store.putAgent({ ...agent, state: 'failed', reason: failures.dispatch }, attempt)
  }
}

async function currentAttempt(store: AgentStore, attemptId: string) {
  const attempt = await store.getAgent(id)
  return attempt?.state === 'installing' && attempt.attemptId === attemptId ? attempt : undefined
}

/** The worker must not start EC2 for a stale console request. */
export async function dispatchAgentBuild(store: AgentStore, attemptId: string, dispatch: Dispatch) {
  const attempt = await currentAttempt(store, attemptId)
  if (attempt) await dispatchBuild(store, attempt, dispatch)
}

/** A delayed runner delivery cannot build or publish a superseded attempt. */
export async function finishAgentBuild(
  store: AgentStore,
  attemptId: string,
  runtime: DockerBuildRuntime,
) {
  const attempt = await currentAttempt(store, attemptId)
  if (attempt) await build(store, attempt, runtime)
}

async function build(store: AgentStore, attempt: Installing, runtime: DockerBuildRuntime) {
  let reason = failures.build
  try {
    await runtime.buildImage(image, dockerfile)
    reason = failures.version
    const reported = await runtime.imageVersion(image, command)
    if (reported.trim() === `${version} (Claude Code)`) reason = ''
  } catch {
    // Docker diagnostics can contain host details. Persist only the failed step.
  }
  await store.putAgent(
    reason ? { ...agent, state: 'failed', reason } : { ...agent, state: 'active' },
    attempt,
  )
}

export async function disableAgent(store: AgentStore, name: AgentItem['id']): Promise<boolean> {
  if (name !== id) return false
  const current = await store.getAgent(id)
  if (current?.state !== 'active' || current.default) return false
  return store.putAgent({ ...current, state: 'off' }, current)
}
