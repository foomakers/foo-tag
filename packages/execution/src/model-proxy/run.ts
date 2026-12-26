import { randomBytes, randomUUID } from 'node:crypto'
import { providerIds, type ModelProxyAudit } from '@learnn/shared'
import type { SandboxSnapshot } from '../environment/start-plan.js'
import { anthropicForwarder } from './anthropic-forwarder.js'
import type { ModelApi, ModelRoute, Upstream } from './api.js'
import { issueCapability } from './capability.js'
import { piModel, type PiModel } from './pi-model.js'
import { openGoRoute, openRoute, type OpenCodeGoAccess, type Routes } from './routes.js'
import { modelGate, type BudgetContract } from './gate.js'
import { socketChannels, type ProxySocket } from './server.js'
import { createUsageSettlements } from './settlements.js'

export const modelSocketPath = '/run/model-proxy.sock'
export interface RunGeneration {
  readonly id: string
  readonly generation: number
}

interface ModelProxyOptions {
  audit: ModelProxyAudit
  budget: BudgetContract
  socketRoot: string
  /** Private runner state directory that survives a stop and start. */
  settlementDir?: string | undefined
  /** The route of a run without an environment. */
  model: string
  provider: string | undefined
  apiKey: string
  routes?: Routes
  openCodeGo?: OpenCodeGoAccess | undefined
  ttlMs: number
  transport?: typeof fetch
}

type GateRoute = { model: string; provider: string | undefined; api?: ModelApi } & (
  | Upstream
  | { upstream: () => Promise<Upstream | undefined> }
)

const isApiRoute = (route: ModelRoute | SandboxSnapshot): route is ModelRoute =>
  providerIds.some(id => id === route.provider)

export function createModelProxy(options: ModelProxyOptions) {
  const { audit, budget, socketRoot, settlementDir, ttlMs } = options
  const { model, provider, apiKey, routes, transport, openCodeGo } = options
  if (!budget) throw new Error('model proxy requires a budget')
  if (!model.trim() || !Number.isSafeInteger(ttlMs) || ttlMs <= 0)
    throw new Error('invalid model proxy configuration')
  const forward = anthropicForwarder(apiKey, transport)
  const settlements = createUsageSettlements(usage => budget.record(usage), settlementDir)
  const gateFor = (route: GateRoute) => (job: string, run: RunGeneration, token: string) => {
    const context = { job, run: run.id, generation: run.generation }
    const cap = issueCapability(context, Date.now() + ttlMs, token)
    return modelGate({
      ...route,
      context,
      cap,
      budget,
      settlements,
      audit: row => audit.append(row),
      now: Date.now,
    })
  }
  const { countTokens, inputBound } = forward
  const byDefault = gateFor({ model, provider, forward, countTokens, inputBound })
  const channelFor = socketChannels(socketRoot, 'model-', modelSocketPath)
  return {
    /**
     * `requested` is the environment's route; without one the run uses the configured model.
     * `socket` is the one of an earlier lease closed with `keepSocket`: a container's mounts are fixed.
     */
    async open(requested?: ModelRoute | SandboxSnapshot, socket?: ModelSocket) {
      if (!requested) return leaseOn(await channelFor(socket), { model, pi: piModel() }, byDefault)
      if (!isApiRoute(requested)) {
        const grant = await openGoRoute(requested, openCodeGo)
        const target = { model: grant.model, pi: piModel(requested) }
        return leaseOn(await channelFor(socket), target, gateFor(grant))
      }
      const { route, inputLimit, api, upstream } = await openRoute(requested, routes, transport)
      return leaseOn(
        await channelFor(socket),
        { model: route.model, pi: piModel(route, inputLimit) },
        gateFor({ ...route, api, upstream }),
      )
    },
  }
}

type Gate = ReturnType<typeof modelGate>
export type ModelSocket = ProxySocket
type ModelChannel = Awaited<ReturnType<ReturnType<typeof socketChannels>>>

/** The right of one run to use the socket. */
function leaseOn(
  { socket, serve, close }: ModelChannel,
  target: { model: string; pi: PiModel },
  gateOf: (job: string, run: RunGeneration, token: string) => Gate,
) {
  const token = randomBytes(32).toString('hex')
  let used = false
  return {
    ...target,
    token,
    socket,
    /** Ends the capability, and the socket too unless the container stays for another run. */
    close: async (keepSocket = false) => {
      used = true
      await close(keepSocket)
    },
    activate(job: string, run: RunGeneration = { id: randomUUID(), generation: 1 }) {
      if (used) throw new Error('model proxy lease already activated or closed')
      used = true
      serve(gateOf(job, run, token))
    },
  }
}

export type RunModelProxy = ReturnType<typeof createModelProxy>
export type ModelLease = Awaited<ReturnType<RunModelProxy['open']>>
