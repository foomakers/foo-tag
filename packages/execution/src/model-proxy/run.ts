import { randomBytes, randomUUID } from 'node:crypto'
import { chmod, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import type { ModelProxyAudit } from '@learnn/shared'
import { anthropicForwarder } from './anthropic-forwarder.js'
import type { ModelApi, ModelRoute, Upstream } from './api.js'
import { issueCapability } from './capability.js'
import { piModel, type PiModel } from './pi-model.js'
import { openRoute, type Routes } from './routes.js'
import { modelGate, type BudgetContract } from './gate.js'
import { listenModelSocket } from './server.js'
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
  ttlMs: number
  transport?: typeof fetch
}

type GateRoute = { model: string; provider: string | undefined; api?: ModelApi } & (
  | Upstream
  | { upstream: () => Promise<Upstream | undefined> }
)

export function createModelProxy({
  audit,
  budget,
  socketRoot,
  settlementDir,
  model,
  provider,
  apiKey,
  routes,
  ttlMs,
  transport,
}: ModelProxyOptions) {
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
  return {
    /** `requested` is the environment's route; without one the run uses the configured model. */
    async open(requested?: ModelRoute) {
      if (!requested) return openModelLease(socketRoot, { model, pi: piModel() }, byDefault)
      const { route, inputLimit, api, upstream } = await openRoute(requested, routes, transport)
      return openModelLease(
        socketRoot,
        { model: route.model, pi: piModel(route, inputLimit) },
        gateFor({ ...route, api, upstream }),
      )
    },
  }
}

async function openModelLease(
  socketRoot: string,
  target: { model: string; pi: PiModel },
  activate: (job: string, run: RunGeneration, token: string) => ReturnType<typeof modelGate>,
) {
  const dir = await mkdtemp(join(socketRoot, 'model-'))
  const hostPath = join(dir, 's')
  const token = randomBytes(32).toString('hex')
  let gate: ReturnType<typeof modelGate> | undefined
  let closing: Promise<void> | undefined
  let stop: (() => Promise<void>) | undefined
  const close = () => {
    gate = undefined
    return (closing ??= (async () => {
      try {
        await stop?.()
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    })())
  }
  try {
    stop = await listenModelSocket(hostPath, (req, signal) =>
      gate ? gate(req, signal) : Promise.resolve(new Response(null, { status: 403 })),
    )
    // A private host directory encloses the inode mounted for container uid 10001.
    await chmod(hostPath, 0o666)
  } catch (error) {
    await close()
    throw error
  }
  return {
    ...target,
    token,
    socket: { hostPath, containerPath: modelSocketPath },
    close,
    activate(job: string, run: RunGeneration = { id: randomUUID(), generation: 1 }) {
      if (closing || gate) throw new Error('model proxy lease already activated or closed')
      gate = activate(job, run, token)
    },
  }
}

export type RunModelProxy = ReturnType<typeof createModelProxy>
export type ModelLease = Awaited<ReturnType<RunModelProxy['open']>>
