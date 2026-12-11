import type { ProxyCallMetadata } from './audit-store.js'
import type { Generation, issueCapability } from './capability.js'
import type { ModelRequest } from './server.js'

interface GateOptions {
  context: Generation
  cap: ReturnType<typeof issueCapability>
  model: string
  audit(row: ProxyCallMetadata): void
  forward(body: object, beta: string | undefined, signal: AbortSignal): Promise<Response>
  now(): number
}

export function modelGate(options: GateOptions) {
  return async (request: ModelRequest, signal: AbortSignal): Promise<Response> => {
    const { method, body, bytes } = request
    const timestamp = options.now()
    const messages = request.path === '/v1/messages' || request.path === '/v1/messages?beta=true'
    const audit = (outcome: ProxyCallMetadata['outcome']) =>
      options.audit({
        ...options.context,
        method,
        path: messages ? '/v1/messages' : '<unknown>',
        bytes,
        timestamp,
        outcome,
      })
    if (!options.cap.validate(request.token, options.context, timestamp)) {
      audit('rejected-capability')
      return new Response(null, { status: 403 })
    }
    if (!messages || method !== 'POST' || !isRequestBody(body)) {
      audit('invalid-request')
      return new Response(null, { status: 400 })
    }
    if (!matchesModel(body, options.model) || !allowedBetas(request.beta)) {
      audit('refused-provider')
      return new Response(null, { status: 403 })
    }
    audit('forward')
    try {
      return await options.forward(
        body,
        typeof request.beta === 'string' ? request.beta : undefined,
        signal,
      )
    } catch {
      return new Response(null, { status: 502 })
    }
  }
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
function allowedBetas(beta: ModelRequest['beta']): boolean {
  return (
    !beta ||
    (typeof beta === 'string' &&
      beta.split(',').every(feature => supportedBetas.has(feature.trim())))
  )
}
