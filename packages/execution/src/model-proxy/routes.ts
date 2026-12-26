import { randomUUID } from 'node:crypto'
import { subscriptionProviderId, type SandboxSnapshot } from '@learnn/shared'
import { anthropicApi, openCodeGoApi } from './anthropic-api.js'
import { anthropicForwarder } from './anthropic-forwarder.js'
import type { ModelRoute, Upstream } from './api.js'
import { openCodeGoForwarder } from './opencode-go-forwarder.js'
import { responsesApi, responsesForwarder } from './responses-api.js'

/** What the service grants a route now. Read on every generation: an admin can switch it off. */
export interface RouteAccess {
  readonly apiKey: string
  /** Largest prompt of the model, in tokens; required but on Anthropic. */
  readonly inputLimit?: number | undefined
  /** The model accepts a reasoning effort. */
  readonly effort?: boolean | undefined
}

/** Undefined when the provider is off or the model not allowed. */
export type Routes = (route: ModelRoute) => Promise<RouteAccess | undefined>

export interface OpenCodeGoAccess {
  transport: typeof fetch
  keyFor(snapshot: SandboxSnapshot): Promise<string | undefined>
}

/** A subscription grants one whole run. A new lease needs a fresh grant and session. */
export async function openGoRoute(snapshot: SandboxSnapshot, access?: OpenCodeGoAccess) {
  const { provider, model, agent, environmentId } = snapshot
  if (
    provider !== subscriptionProviderId ||
    agent !== 'pi' ||
    !environmentId?.trim() ||
    !access?.transport
  )
    throw new Error('model route unavailable')
  const key = await access.keyFor(snapshot).catch(() => undefined)
  if (!key) throw new Error('model route unavailable')
  const upstream = openCodeGoForwarder(key, randomUUID(), access.transport)
  return { provider, model, api: openCodeGoApi(model), ...upstream }
}

function upstreamOf(
  { provider, agent }: ModelRoute,
  { apiKey, inputLimit }: RouteAccess,
  transport?: typeof fetch,
): Upstream | undefined {
  if (!apiKey.trim()) return undefined
  if (agent === 'claude-code' && (provider !== 'anthropic' || /^sk-ant-oat/i.test(apiKey.trim())))
    return undefined
  if (provider === 'anthropic') {
    const forward = anthropicForwarder(apiKey, transport)
    const { countTokens, inputBound } = forward
    return { forward, countTokens, inputBound }
  }
  return inputLimit === undefined
    ? undefined
    : responsesForwarder({ provider, apiKey, inputLimit }, transport)
}

/** A model that takes an effort is always sent one, so what it spends is the service's choice. */
const withEffort = (
  { provider, model, effort, agent }: ModelRoute,
  access: RouteAccess,
): ModelRoute => ({
  agent,
  provider,
  model,
  effort: effort ?? (provider !== 'anthropic' && access.effort ? 'medium' : undefined),
})

/** Checks the route now; `upstream` checks it again on each generation. */
export async function openRoute(
  requested: ModelRoute,
  routes: Routes | undefined,
  transport?: typeof fetch,
) {
  const upstream = async () => {
    const access = await routes?.(requested)
    return access && upstreamOf(requested, access, transport)
  }
  const access = await routes?.(requested)
  if (!access || !upstreamOf(requested, access, transport))
    throw new Error('model route unavailable')
  const route = withEffort(requested, access)
  const api = route.provider === 'anthropic' ? anthropicApi(route) : responsesApi(route)
  return { route, inputLimit: access.inputLimit, api, upstream }
}
