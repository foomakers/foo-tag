import { randomUUID } from 'node:crypto'
import type { ProxyCallMetadata } from '@learnn/shared'
import { trackUsage } from './anthropic-forwarder.js'
import { anthropicApi } from './anthropic-api.js'
import type { ModelApi, Upstream } from './api.js'
import type { Generation, issueCapability } from './capability.js'
import type { ModelRequest } from './server.js'

type Call = { jobId: string; runId: string; model: string; provider: string | undefined }
type Settlement = { settlementId: string; inputTokens: number; outputTokens: number }

export interface BudgetContract {
  requiresInputBound(model: string, provider: string | undefined): boolean | Promise<boolean>
  check(
    request: Call & { promptTokens: number | null; maxOutputTokens: number },
  ): { allowed: boolean } | Promise<{ allowed: boolean }>
  record(usage: Call & Settlement): unknown
}

type GateOptions = GateContext &
  /** Asked on each generation: undefined once the provider is off or the model not allowed. */
  (Upstream | { upstream: () => Promise<Upstream | undefined> })

interface GateContext {
  context: Generation
  cap: ReturnType<typeof issueCapability>
  model: string
  provider: string | undefined
  /** Default: Anthropic's. */
  api?: ModelApi
  budget: BudgetContract
  settlements?: ReturnType<typeof createUsageSettlements>
  audit(row: ProxyCallMetadata): Promise<void>
  now(): number
}

type Unreported = { inputTokens: number; outputTokens: number } | undefined

/** Keep each charge and its in-flight write until the ledger confirms it. */
export function createUsageSettlements(record: BudgetContract['record']) {
  const pending = new Set<() => Promise<void>>()
  return {
    record(usage: Call & Settlement) {
      let writing: Promise<void> | undefined
      const write = () =>
        (writing ??= Promise.resolve()
          .then(() => record(usage))
          .then(
            () => void pending.delete(write),
            error => {
              writing = undefined
              throw error
            },
          ))
      pending.add(write)
      return write()
    },
    async reconcile() {
      try {
        while (pending.size) await Promise.all(Array.from(pending, write => write()))
        return true
      } catch {
        return false
      }
    },
  }
}

/** A lease stays busy until the response is accounted for, even after headers arrive. */
function serializeGenerations(record: (usage: Settlement) => unknown, api: ModelApi) {
  let ready = Promise.resolve()
  return async (send: () => Promise<{ response: Response; unreported?: Unreported }>) => {
    const previous = ready
    let release!: () => void
    ready = new Promise(resolve => {
      release = resolve
    })
    await previous
    try {
      const { response, unreported } = await send()
      const settlementId = randomUUID()
      return trackUsage(response, usage => record({ ...usage, settlementId }), release, {
        read: api.readUsage,
        unreported,
      })
    } catch (error) {
      release()
      throw error
    }
  }
}

function refuser(options: GateContext, request: ModelRequest, path: string, timestamp: number) {
  const audit = (outcome: ProxyCallMetadata['outcome']) =>
    options.audit({
      ...options.context,
      method: request.method,
      path,
      bytes: request.bytes,
      timestamp,
      outcome,
    })
  const refuse = async (outcome: ProxyCallMetadata['outcome'], status: number) => {
    await audit(outcome)
    return new Response(null, { status })
  }
  return Object.assign(refuse, { audit })
}

/** An unusable count refuses the request: undefined. */
async function estimateOf(count: Promise<number>): Promise<number | undefined> {
  const estimate = await count.catch(() => undefined)
  return Number.isSafeInteger(estimate) && Number(estimate) >= 0 ? estimate : undefined
}

/** A valid request, waiting for its turn on the lease. */
interface Admitted {
  request: ModelRequest
  parsed: Exclude<ReturnType<ModelApi['validate']>, { error: string }>
  upstream: Upstream
  estimate: number
  refuse: ReturnType<typeof refuser>
  signal: AbortSignal
}

export function modelGate(options: GateOptions) {
  const { model, provider, context, cap, budget, api = anthropicApi({ model }) } = options
  const call = { jobId: context.job, runId: context.run, model, provider }
  const settlements = options.settlements ?? createUsageSettlements(usage => budget.record(usage))
  const serialize = serializeGenerations(usage => settlements.record({ ...call, ...usage }), api)
  const generate = async ({ request, parsed, upstream, estimate, refuse, signal }: Admitted) => {
    const { body, beta, maxOutputTokens } = parsed
    const { token, bytes } = request
    signal.throwIfAborted()
    const promptTokens = (await budget.requiresInputBound(model, provider))
      ? await upstream.inputBound(model, estimate, signal)
      : estimate
    signal.throwIfAborted()
    if (!cap.validate(token, context, options.now()))
      return { response: await refuse('rejected-capability', 403) }
    const decision = await budget.check({ ...call, promptTokens, maxOutputTokens })
    if (!decision.allowed) return { response: await refuse('refused-budget', 403) }
    await refuse.audit('forward')
    // A token is at least one byte of the request.
    const unreported = api.chargesUnreported
      ? { inputTokens: Math.min(promptTokens ?? bytes, bytes), outputTokens: maxOutputTokens }
      : undefined
    try {
      return { response: await upstream.forward(body, beta, signal), unreported }
    } catch {
      return { response: new Response(null, { status: 502 }) }
    }
  }
  return async (request: ModelRequest, signal: AbortSignal): Promise<Response> => {
    const timestamp = options.now()
    const known = api.paths.includes(request.path)
    const refuse = refuser(options, request, known ? api.paths[0]! : '<unknown>', timestamp)
    if (!cap.validate(request.token, context, timestamp)) return refuse('rejected-capability', 403)
    if (!known || request.method !== 'POST') return refuse('invalid-request', 400)
    const parsed = api.validate(request)
    if (parsed.error !== undefined) return refuse(parsed.error, parsed.status)
    return serialize(async () => {
      if (!(await settlements.reconcile())) return { response: await refuse('refused-budget', 503) }
      signal.throwIfAborted()
      if (!cap.validate(request.token, context, options.now()))
        return { response: await refuse('rejected-capability', 403) }
      const upstream =
        'upstream' in options ? await options.upstream().catch(() => undefined) : options
      if (!upstream) return { response: await refuse('refused-provider', 403) }
      const estimate = await estimateOf(upstream.countTokens(parsed.body, parsed.beta, signal))
      if (estimate === undefined) return { response: await refuse('refused-budget', 502) }
      return generate({ request, parsed, upstream, estimate, refuse, signal })
    })
  }
}
