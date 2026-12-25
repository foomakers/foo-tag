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
  const channelFor = modelChannels(socketRoot)
  return {
    /**
     * `requested` is the environment's route; without one the run uses the configured model.
     * `socket` is the one of an earlier lease closed with `keepSocket`: a container's mounts are fixed.
     */
    async open(requested?: ModelRoute, socket?: ModelSocket) {
      if (!requested) return leaseOn(await channelFor(socket), { model, pi: piModel() }, byDefault)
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
export interface ModelSocket {
  readonly hostPath: string
  readonly containerPath: string
}
interface ModelChannel {
  readonly socket: ModelSocket
  serve(gate: Gate | undefined): void
  close(): Promise<void>
}

/** A new channel, or the open one of a socket. */
function modelChannels(socketRoot: string) {
  const channels = new Map<string, ModelChannel>()
  return async (socket?: ModelSocket): Promise<ModelChannel> => {
    if (!socket) return openChannel(socketRoot, channels)
    const channel = channels.get(socket.hostPath)
    if (!channel) throw new Error('model proxy socket is closed')
    return channel
  }
}

/** One socket, serving the gate of one lease at a time. */
async function openChannel(
  socketRoot: string,
  channels: Map<string, ModelChannel>,
): Promise<ModelChannel> {
  const dir = await mkdtemp(join(socketRoot, 'model-'))
  const hostPath = join(dir, 's')
  let gate: Gate | undefined
  let closing: Promise<void> | undefined
  let stop: (() => Promise<void>) | undefined
  const close = () => {
    gate = undefined
    channels.delete(hostPath)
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
  const channel: ModelChannel = {
    socket: { hostPath, containerPath: modelSocketPath },
    serve: next => void (gate = next),
    close,
  }
  channels.set(hostPath, channel)
  return channel
}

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
      if (keepSocket) serve(undefined)
      else await close()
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
