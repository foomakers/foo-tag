import type { AgentId, Effort, ProviderId } from '@learnn/shared'
import type { ModelRequest } from './server.js'

/** The one model a sandbox may call, and the effort it must use. */
export interface ModelRoute {
  readonly agent?: AgentId | undefined
  readonly provider: ProviderId
  readonly model: string
  readonly effort?: Effort | undefined
}

type Validation =
  | { body: object; beta: string | undefined; maxOutputTokens: number; error?: never }
  | { error: 'invalid-request' | 'refused-provider'; status: number }

export interface Usage {
  input_tokens?: number | null
  cache_creation_input_tokens?: number | null
  cache_read_input_tokens?: number | null
  output_tokens?: number | null
}

/** What the gate knows of a provider's wire format. */
export interface ModelApi {
  /** Accepted paths; the first names the endpoint in the audit. */
  readonly paths: readonly string[]
  validate(request: Pick<ModelRequest, 'body' | 'beta'>): Validation
  /** Reads a stream event into `usage`; true once the counts are final. */
  readUsage(event: unknown, usage: Usage): boolean
  /** A response that ends without its counts is charged at the checked maximum. */
  readonly chargesUnreported: boolean
}

export interface Upstream {
  countTokens(body: object, beta: string | undefined, signal: AbortSignal): Promise<number>
  inputBound(model: string, estimate: number, signal: AbortSignal): Promise<number | null>
  forward(body: object, beta: string | undefined, signal: AbortSignal): Promise<Response>
}

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

export const isLimit = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0

export const invalid = { error: 'invalid-request', status: 400 } as const
export const refused = { error: 'refused-provider', status: 403 } as const
