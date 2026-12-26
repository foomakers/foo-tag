import type { KeyView } from '../keys'

export interface Model {
  id: string
  inputLimit?: number
  effort?: boolean
}

export interface Provider {
  id: string
  key: KeyView
  on: boolean
  models: Model[]
  /** Monthly cap; null is no cap. */
  capUsd: number | null
}

export interface Subscription {
  id: 'opencode-go'
  key: { source: 'console'; hint: string } | null
  on: boolean
  models: string[]
}

const NAMES: Record<string, string> = {
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  openrouter: 'OpenRouter',
  'opencode-go': 'OpenCode Go',
}
export const providerName = (id: string) => NAMES[id] ?? id
