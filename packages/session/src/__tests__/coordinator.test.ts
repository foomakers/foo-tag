import { describe, it, expect } from 'vitest'
import { generateReply } from '../coordinator.js'
import { FakeAnthropicClient } from '../test-utils/index.js'

describe('generateReply', () => {
  it('returns the model reply on success', async () => {
    const client = new FakeAnthropicClient({ reply: 'the answer' })
    const result = await generateReply(client, 'the prompt')
    expect(result).toEqual({ ok: true, text: 'the answer' })
    expect(client.prompts).toEqual(['the prompt'])
  })

  it('converts a provider failure into a negative result (edge case)', async () => {
    const result = await generateReply(new FakeAnthropicClient({ fail: true }), 'x')
    expect(result).toEqual({ ok: false })
  })
})
