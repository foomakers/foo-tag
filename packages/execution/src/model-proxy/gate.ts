import type { ProxyCallMetadata } from './audit-store.js'
import { trackUsage } from './anthropic-forwarder.js'
import type { Generation, issueCapability } from './capability.js'
import type { ModelRequest } from './server.js'

type Call = { jobId: string; runId: string; model: string }

export interface BudgetContract {
  requiresInputBound(model: string): boolean
  check(request: Call & { promptTokens: number | null; maxOutputTokens: number }): {
    allowed: boolean
  }
  record(usage: Call & { inputTokens: number; outputTokens: number }): void
}

interface GateOptions {
  context: Generation
  cap: ReturnType<typeof issueCapability>
  model: string
  budget: BudgetContract
  countTokens(body: object, beta: string | undefined, signal: AbortSignal): Promise<number>
  inputBound(model: string, estimate: number, signal: AbortSignal): Promise<number | null>
  audit(row: ProxyCallMetadata): void
  forward(body: object, beta: string | undefined, signal: AbortSignal): Promise<Response>
  now(): number
}

export function modelGate(options: GateOptions) {
  const { model, context, cap, budget } = options
  const call = { jobId: context.job, runId: context.run, model }
  return async (request: ModelRequest, signal: AbortSignal): Promise<Response> => {
    const { method, bytes } = request
    const timestamp = options.now()
    const messages = isMessagesPath(request.path)
    const audit = (outcome: ProxyCallMetadata['outcome']) =>
      options.audit({
        ...context,
        method,
        path: messages ? '/v1/messages' : '<unknown>',
        bytes,
        timestamp,
        outcome,
      })
    const refuse = (outcome: ProxyCallMetadata['outcome'], status: number) => {
      audit(outcome)
      return new Response(null, { status })
    }
    if (!cap.validate(request.token, context, timestamp)) return refuse('rejected-capability', 403)
    const parsed = validateRequest(request, model, messages)
    if (parsed.error) return refuse(parsed.error, parsed.status)
    const { body, beta } = parsed
    let promptTokens: number | null
    try {
      const estimate = await options.countTokens(body, beta, signal)
      if (!Number.isSafeInteger(estimate) || estimate < 0) return refuse('refused-budget', 502)
      promptTokens = budget.requiresInputBound(model)
        ? await options.inputBound(model, estimate, signal)
        : estimate
    } catch {
      return refuse('refused-budget', 502)
    }
    if (!cap.validate(request.token, context, options.now()))
      return refuse('rejected-capability', 403)
    if (!budget.check({ ...call, promptTokens, maxOutputTokens: body.max_tokens }).allowed)
      return refuse('refused-budget', 403)
    audit('forward')
    try {
      const response = await options.forward(body, beta, signal)
      return trackUsage(response, usage => budget.record({ ...call, ...usage }))
    } catch {
      return new Response(null, { status: 502 })
    }
  }
}

function isMessagesPath(path: string) {
  return path === '/v1/messages' || path === '/v1/messages?beta=true'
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
