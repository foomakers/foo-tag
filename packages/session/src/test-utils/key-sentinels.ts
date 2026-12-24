import { inspect } from 'node:util'
import type { ProviderId } from '@learnn/shared'
import type { TransportScript } from './fake-model-transport.js'

// The marker sits on both sides of a dot, so a key that is only partly redacted still shows it.
const sentinel = (prefix: string, id: ProviderId) => `${prefix}LEAK-${id}.LEAK-${id}`

export const sentinelKeys: Record<ProviderId, string> = {
  anthropic: sentinel('sk-ant-', 'anthropic'),
  openai: sentinel('sk-proj-', 'openai'),
  openrouter: sentinel('sk-or-v1-', 'openrouter'),
}
export const sentinelProviders = Object.keys(sentinelKeys) as ProviderId[]

/** All that a value shows when printed; an error also gives its message, stack, JSON and causes. */
function exposedText(value: unknown): string {
  const all = inspect(value, {
    depth: Infinity,
    showHidden: true,
    maxArrayLength: Infinity,
    maxStringLength: Infinity,
    breakLength: Infinity,
  })
  if (!(value instanceof Error)) return all
  const { message, stack, cause } = value
  const causes = cause === undefined ? '' : exposedText(cause)
  return [message, stack, String(value), JSON.stringify(value), all, causes].join('\n')
}

/** Providers whose sentinel key shows up, whole or in part, in any of the values. */
export function leakedKeys(...values: unknown[]): ProviderId[] {
  const text = values.map(exposedText).join('\n')
  return sentinelProviders.filter(id => text.includes(`LEAK-${id}`))
}

const echo = (key: string) => `Incorrect API key provided: ${key}`
const errorBody = (key: string) => ({ error: { type: 'invalid_key', message: echo(key) } })

/** Provider failures that repeat the key everywhere a provider or a proxy could put it. */
export const echoingFailures = {
  '401': key => ({ status: 401, statusText: echo(key), body: JSON.stringify(errorBody(key)) }),
  '500': key => ({ status: 500, statusText: echo(key), body: echo(key) }),
  'network error': key => ({
    throws: new TypeError(echo(key), { cause: new Error(echo(key)) }),
  }),
  'error in a 200': key => ({ json: { ...errorBody(key), status: 'failed' } }),
} satisfies Record<string, (key: string) => TransportScript>
export type EchoingFailure = keyof typeof echoingFailures
export const echoingFailureNames = Object.keys(echoingFailures) as EchoingFailure[]

/** The key a request carries: Anthropic's own header, or the bearer token. */
export function sentKey(init: RequestInit): string | undefined {
  const headers = new Headers(init.headers)
  return headers.get('x-api-key') ?? headers.get('authorization')?.replace(/^Bearer /, '')
}
