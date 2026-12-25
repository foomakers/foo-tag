import type { ModelRequest } from './server.js'
import { invalid, isLimit, isRecord, refused, type ModelApi, type ModelRoute } from './api.js'
import { readAnthropicUsage } from './anthropic-forwarder.js'

/** The Messages API. Without an `effort` pi's own is accepted. */
export const anthropicApi = ({
  model,
  effort,
}: Pick<ModelRoute, 'model' | 'effort'>): ModelApi => ({
  paths: ['/v1/messages', '/v1/messages?beta=true'],
  validate: ({ body, beta }) => {
    if (!isRecord(body)) return invalid
    if (!matchesModel(body, model) || !allowedBetas(beta) || !matchesEffort(body, effort))
      return refused
    const { max_tokens: maxOutputTokens } = body
    return isLimit(maxOutputTokens) ? { body, beta, maxOutputTokens } : invalid
  },
  readUsage: readAnthropicUsage,
  chargesUnreported: false,
})

/** An older model has no effort field: pi sends it a thinking budget instead. */
function matchesEffort({ output_config: config }: Record<string, unknown>, effort?: string) {
  const sent = isRecord(config) ? config['effort'] : undefined
  return effort === undefined || sent === undefined || sent === effort
}

function matchesModel(body: Record<string, unknown>, model: string): boolean {
  return (
    body['model'] === model &&
    !('fallbacks' in body) &&
    !('mcp_servers' in body) &&
    (!('tools' in body) || clientTools(body['tools'])) &&
    (!('provider' in body) || body['provider'] === 'anthropic')
  )
}

function clientTools(tools: unknown): boolean {
  return (
    Array.isArray(tools) &&
    tools.every(
      tool =>
        isRecord(tool) && (!('type' in tool) || tool['type'] === 'custom') && !('model' in tool),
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
