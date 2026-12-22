import { describe, expect, it } from 'vitest'
import { AnthropicManagedAgentsSdk, type FetchLike } from './anthropic-managed-agents.js'

const response = (value: unknown) => ({
  ok: true,
  status: 200,
  json: async () => value,
  body: (async function* () {})(),
})

describe('session history pagination', () => {
  it('ends on a last page that omits next_page, as the real API does', async () => {
    const fetch: FetchLike = async () => response({ data: [] })
    const sdk = new AnthropicManagedAgentsSdk({
      apiKey: 'key',
      agentId: 'agent',
      environmentId: 'environment',
      fetch,
    })

    await expect(
      sdk.startTurn('session', 'hello', new AbortController().signal),
    ).resolves.toBeDefined()
  })
})
