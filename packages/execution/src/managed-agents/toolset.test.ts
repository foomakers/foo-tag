import { describe, expect, it } from 'vitest'
import { ManagedAgentsSandboxProvider } from './provider.js'
import type { ManagedAgentsSdk, SessionDefinition } from './sdk.js'

describe('managed agents tools', () => {
  it('keeps the built-in toolset when adding the memory tool, since overrides replace it', async () => {
    const opened: SessionDefinition[] = []
    const sdk: ManagedAgentsSdk = {
      openSession: async definition => {
        opened.push(definition)
        return { sessionId: 'session' }
      },
      sendEvent: async () => {},
      sendToolResult: async () => {},
      events: async function* () {},
      closeSession: async () => {},
    }
    const provider = new ManagedAgentsSandboxProvider({
      sdk,
      resolveMount: async () => ({ commit: 'abc', skills: [] }),
    })

    await provider.startJob({
      channelId: 'C1',
      repo: 'owner/name',
      prompt: 'run',
      proposeMemory: async () => ({ text: 'ok' }),
    } as unknown as Parameters<typeof provider.startJob>[0])

    expect(opened[0]?.agent.tools?.map(tool => tool.type)).toEqual([
      'agent_toolset_20260401',
      'custom',
    ])
  })
})
