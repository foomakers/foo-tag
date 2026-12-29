import { dockerAgents } from '../agents/catalogue.js'
import type { ModelRequest } from './server.js'
import { invalid, isLimit, isRecord, refused, type ModelApi, type ModelRoute } from './api.js'
import { readAnthropicUsage } from './anthropic-forwarder.js'

/** Go speaks Messages but accepts no client routing hints, including "anthropic". */
export function openCodeGoApi(model: string): ModelApi {
  const messages = anthropicApi({ model })
  return {
    ...messages,
    validate(request) {
      const { body } = request
      if (isRecord(body) && ('provider' in body || 'models' in body)) return refused
      return messages.validate(request)
    },
  }
}

/** The Messages API. Without an `effort` pi's own is accepted. */
export const anthropicApi = ({
  agent,
  model,
  effort,
}: Pick<ModelRoute, 'agent' | 'model' | 'effort'>): ModelApi => ({
  paths: ['/v1/messages', '/v1/messages?beta=true'],
  validate: ({ body, beta }) => {
    if (!isRecord(body)) return invalid
    const claude = agent === 'claude-code'
    if (
      !matchesModel(body, model, claude) ||
      !allowedBetas(beta, claude ? claudeBetas : piBetas) ||
      !matchesEffort(body, claude, effort)
    )
      return refused
    const { max_tokens: maxOutputTokens } = body
    return isLimit(maxOutputTokens) ? { body, beta, maxOutputTokens } : invalid
  },
  readUsage: readAnthropicUsage,
  chargesUnreported: false,
})

/** An older model has no effort field: pi sends it a thinking budget instead. */
function matchesEffort(
  { output_config: config }: Record<string, unknown>,
  claude: boolean,
  effort?: string,
) {
  const sent = isRecord(config) ? config['effort'] : undefined
  // Without --effort, the pinned client sends high or omits it (Haiku).
  if (claude) return sent === effort || (effort === undefined && sent === 'high')
  return effort === undefined || sent === undefined || sent === effort
}

function matchesModel(body: Record<string, unknown>, model: string, claude: boolean): boolean {
  return (
    body['model'] === model &&
    !('fallbacks' in body) &&
    !('mcp_servers' in body) &&
    (!('tools' in body) || clientTools(body['tools'], claude)) &&
    (!('provider' in body) || body['provider'] === 'anthropic')
  )
}

const claudeTools = new Set<unknown>(dockerAgents['claude-code'].tools)
function clientTools(tools: unknown, claude: boolean): boolean {
  return (
    Array.isArray(tools) &&
    tools.every(
      tool =>
        isRecord(tool) &&
        (!('type' in tool) || tool['type'] === 'custom') &&
        !('model' in tool) &&
        (!claude || claudeTools.has(tool['name'])),
    )
  )
}

const piBetas = new Set([
  'fine-grained-tool-streaming-2025-05-14',
  'interleaved-thinking-2025-05-14',
  'mid-conversation-output-config-2026-07-01',
  'thinking-binding-controls-2026-08-01',
])
const claudeBetas = new Set([
  'claude-code-20250219',
  'interleaved-thinking-2025-05-14',
  'context-management-2025-06-27',
  'thinking-token-count-2026-05-13',
  'effort-2025-11-24',
  'thinking-display-updates-2026-08-18',
])
function allowedBetas(
  beta: ModelRequest['beta'],
  supportedBetas: Set<string>,
): beta is string | undefined {
  return (
    !beta ||
    (typeof beta === 'string' &&
      beta.split(',').every(feature => supportedBetas.has(feature.trim())))
  )
}
