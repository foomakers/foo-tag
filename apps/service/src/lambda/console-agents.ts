import { can, type RolesStores } from '@learnn/collaboration'
import {
  disableAgent,
  installAgent,
  listAgents,
  type BuildTarget,
  type DockerBuildRuntime,
} from '@learnn/execution'
import type { AgentStore, ConsoleUser } from '@learnn/shared'
import type { Queue } from './queue.js'

export interface AgentsDeps {
  store: AgentStore
  target: BuildTarget | undefined
}

/** Local builds require explicit host injection. Lambda only sends a claim to the worker. */
export function agentTarget(
  runtime: DockerBuildRuntime | undefined,
  queue: Queue | undefined,
): BuildTarget | undefined {
  if (runtime) return { runtime }
  if (!queue) return
  return {
    dispatch: id =>
      queue.send({
        message: { kind: 'agent-build', build: 'claude-code', id },
        groupId: 'agent-build:claude-code',
        deduplicationId: `agent-build:${id}`,
      }),
  }
}

type Answer = [status: number, body: unknown]
const unavailable: Answer = [503, { error: 'unavailable' }]
const conflict: Answer = [409, { error: 'invalid_transition' }]
type AgentsRoute = 'GET /api/agents' | 'POST /api/agents'

export const isAgentsRoute = (route: string): route is AgentsRoute =>
  route === 'GET /api/agents' || route === 'POST /api/agents'

function isChange(body: unknown): body is { id: 'claude-code'; action: unknown } {
  return (
    body !== null &&
    typeof body === 'object' &&
    Object.keys(body).length === 2 &&
    'id' in body &&
    body.id === 'claude-code' &&
    'action' in body
  )
}

async function changeAgent({ store, target }: AgentsDeps, body: unknown): Promise<Answer> {
  if (!isChange(body)) return [400, { error: 'invalid' }]
  const { id, action } = body
  if (action === 'disable') {
    if (!(await disableAgent(store, id))) return conflict
  } else {
    if (action !== 'install' && action !== 'retry') return [400, { error: 'invalid' }]
    if (!target) return unavailable
    const from = action === 'install' ? 'off' : 'failed'
    if (!(await installAgent(store, id, target, from))) return conflict
  }
  return [200, { status: 'saved' }]
}

export async function agentsAnswer(
  roles: RolesStores,
  deps: AgentsDeps | undefined,
  user: ConsoleUser,
  { route, body }: { route: AgentsRoute; body: unknown },
): Promise<Answer> {
  if (!(await can(roles, user.id, { action: 'org-defaults' })))
    return [403, { error: 'org_admin_required' }]
  if (!deps) return unavailable
  try {
    if (route === 'GET /api/agents') return [200, { agents: await listAgents(deps.store) }]
    return await changeAgent(deps, body)
  } catch {
    // Never log Docker diagnostics or queue addresses through the generic error handler.
    return unavailable
  }
}
