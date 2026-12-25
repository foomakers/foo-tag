import { randomUUID } from 'node:crypto'
import type { AgentItem, AgentStore } from '@learnn/shared'
import type { DockerBuildRuntime } from '../docker-pi/docker-lifecycle.js'
import { dockerAgents } from './catalogue.js'

const id = 'claude-code'
const { image, dockerfile, command, version } = dockerAgents[id]
const agent = { id, image, default: false } as const
type Installing = Extract<AgentItem, { state: 'installing' }>
type BuildTarget = { runtime: DockerBuildRuntime } | { dispatch: (id: string) => Promise<void> }

/** An active record from an older release cannot authorize a different image. */
export async function isClaudeCodeActive(store: Pick<AgentStore, 'getAgent'>) {
  const current = await store.getAgent(id)
  return current?.id === id && current.state === 'active' && current.image === image
}

/** Only the winner of the conditional write may start a build. */
export async function installAgent(store: AgentStore, name: AgentItem['id'], target: BuildTarget) {
  if (name !== id) return
  const current = await store.getAgent(id)
  if (current?.state === 'active' || current?.state === 'installing') return
  if ('runtime' in target) await target.runtime.ping()
  const attempt: Installing = { ...agent, state: 'installing', attemptId: randomUUID() }
  if (!(await store.putAgent(attempt, current))) return
  if ('runtime' in target) return build(store, attempt, target.runtime)
  try {
    await target.dispatch(attempt.attemptId)
  } catch {
    await store.putAgent({ ...agent, state: 'failed', reason: 'Runner dispatch failed' }, attempt)
  }
}

/** A delayed runner delivery cannot build or publish a superseded attempt. */
export async function finishAgentBuild(
  store: AgentStore,
  attemptId: string,
  runtime: DockerBuildRuntime,
) {
  const attempt = await store.getAgent(id)
  if (attempt?.state !== 'installing' || attempt.attemptId !== attemptId) return
  await build(store, attempt, runtime)
}

async function build(store: AgentStore, attempt: Installing, runtime: DockerBuildRuntime) {
  let reason = 'Image build failed'
  try {
    await runtime.buildImage(image, dockerfile)
    reason = 'Version check failed'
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
