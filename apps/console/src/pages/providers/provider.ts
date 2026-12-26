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

export function subscriptionRefusal(error?: string) {
  if (error === 'claude_subscription') return 'Gli abbonamenti Claude non sono ammessi.'
  if (error === 'chatgpt_subscription') return 'Gli abbonamenti ChatGPT non sono ammessi.'
  if (error === 'not_on_shared_use_list')
    return 'Questo abbonamento non è ammesso per l’uso condiviso.'
}

const NAMES: Record<string, string> = {
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  openrouter: 'OpenRouter',
  'opencode-go': 'OpenCode Go',
}
export const providerName = (id: string) => NAMES[id] ?? id
