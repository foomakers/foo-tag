import type { ProxyCallMetadata } from '@learnn/shared'
import { trackUsage } from './anthropic-forwarder.js'
import type { Generation, issueCapability } from './capability.js'
import type { ModelRequest } from './server.js'

type Call = { jobId: string; runId: string; model: string; provider: string | undefined }

export interface BudgetContract {
  requiresInputBound(model: string, provider: string | undefined): boolean | Promise<boolean>
  check(
    request: Call & { promptTokens: number | null; maxOutputTokens: number },
  ): { allowed: boolean } | Promise<{ allowed: boolean }>
  record(usage: Call & { inputTokens: number; outputTokens: number }): unknown
}

interface GateOptions {
  context: Generation
  cap: ReturnType<typeof issueCapability>
  model: string
  provider: string | undefined
  budget: BudgetContract
  countTokens(body: object, beta: string | undefined, signal: AbortSignal): Promise<number>
  inputBound(model: string, estimate: number, signal: AbortSignal): Promise<number | null>
  audit(row: ProxyCallMetadata): Promise<void>
  forward(body: object, beta: string | undefined, signal: AbortSignal): Promise<Response>
  now(): number
}

/** A lease stays busy until the response is accounted for, even after headers arrive. */
function serializeGenerations(record: Parameters<typeof trackUsage>[1]) {
  let ready = Promise.resolve()
  return async (send: () => Promise<Response>) => {
    const previous = ready
    let release!: () => void
    ready = new Promise(resolve => {
      release = resolve
    })
    await previous
    try {
      return trackUsage(await send(), record, release)
    } catch (error) {
      release()
      throw error
    }
  }
}

function refuser(
  options: GateOptions,
  request: ModelRequest,
  messages: boolean,
  timestamp: number,
) {
  const audit = (outcome: ProxyCallMetadata['outcome']) =>
    options.audit({
      ...options.context,
      method: request.method,
      path: messages ? '/v1/messages' : '<unknown>',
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

export function modelGate(options: GateOptions) {
  const { model, provider, context, cap, budget } = options
  const call = { jobId: context.job, runId: context.run, model, provider }
  const serialize = serializeGenerations(usage => budget.record({ ...call, ...usage }))
  return async (request: ModelRequest, signal: AbortSignal): Promise<Response> => {
    const timestamp = options.now()
    const messages = request.path === '/v1/messages' || request.path === '/v1/messages?beta=true'
    const refuse = refuser(options, request, messages, timestamp)
    if (!cap.validate(request.token, context, timestamp)) return refuse('rejected-capability', 403)
    const parsed = validateRequest(request, model, messages)
    if (parsed.error) return refuse(parsed.error, parsed.status)
    const { body, beta } = parsed
    let estimate: number
    try {
      estimate = await options.countTokens(body, beta, signal)
    } catch {
      return refuse('refused-budget', 502)
    }
    if (!Number.isSafeInteger(estimate) || estimate < 0) return refuse('refused-budget', 502)
    return serialize(async () => {
      signal.throwIfAborted()
      const promptTokens = (await budget.requiresInputBound(model, provider))
        ? await options.inputBound(model, estimate, signal)
        : estimate
      signal.throwIfAborted()
      if (!cap.validate(request.token, context, options.now()))
        return refuse('rejected-capability', 403)
      const decision = await budget.check({
        ...call,
        promptTokens,
        maxOutputTokens: body.max_tokens,
      })
      if (!decision.allowed) return refuse('refused-budget', 403)
      await refuse.audit('forward')
      try {
        return await options.forward(body, beta, signal)
      } catch {
        return new Response(null, { status: 502 })
      }
    })
  }
}

function validateRequest({ method, body, beta }: ModelRequest, model: string, messages: boolean) {
  if (!messages || method !== 'POST' || !isRequestBody(body))
    return { error: 'invalid-request', status: 400 } as const
  if (!matchesModel(body, model) || !allowedBetas(beta))
    return { error: 'refused-provider', status: 403 } as const
  if (!hasOutputLimit(body)) return { error: 'invalid-request', status: 400 } as const
  return { body, beta }
}

function hasOutputLimit(body: object): body is { max_tokens: number } {
  return (
    'max_tokens' in body &&
    typeof body.max_tokens === 'number' &&
    Number.isSafeInteger(body.max_tokens) &&
    body.max_tokens > 0
  )
}

function isRequestBody(value: unknown): value is object {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function matchesModel(body: object, model: string): boolean {
  return (
    'model' in body &&
    body.model === model &&
    !('fallbacks' in body) &&
    !('mcp_servers' in body) &&
    (!('tools' in body) || clientTools(body.tools)) &&
    (!('provider' in body) || body.provider === 'anthropic')
  )
}

function clientTools(tools: unknown): boolean {
  return (
    Array.isArray(tools) &&
    tools.every(
      tool =>
        isRequestBody(tool) && (!('type' in tool) || tool.type === 'custom') && !('model' in tool),
    )
  )
}
const supportedBetas = new Set([
  'fine-grained-tool-streaming-2025-05-14',
  'interleaved-thinking-2025-05-14',
  'mid-conversation-output-config-2026-07-01',
  'thinking-binding-controls-2026-08-01',
])
function allowedBetas(beta: ModelRequest['beta']): beta is string | undefined {
  return (
    !beta ||
    (typeof beta === 'string' &&
      beta.split(',').every(feature => supportedBetas.has(feature.trim())))
  )
}
