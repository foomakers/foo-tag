import { describe, it, expect } from 'vitest'
import { classifyMention } from '../triage/classify.js'
import { FakeAnthropicClient } from '../test-utils/index.js'

describe('classifyMention (T-1)', () => {
  it('returns answerable for a high-confidence answerable verdict', async () => {
    const client = new FakeAnthropicClient({
      reply: '{"verdict":"answerable","confidence":"high"}',
    })
    const result = await classifyMention(client, 'what is the latest release?')
    expect(result).toEqual({ kind: 'answerable', confidence: 'high' })
  })

  it('returns needs-sandbox with the named deferral', async () => {
    const client = new FakeAnthropicClient({
      reply: '{"verdict":"needs-sandbox","confidence":"high","deferred":"change the code"}',
    })
    const result = await classifyMention(client, 'fix the login bug')
    expect(result).toEqual({
      kind: 'needs-sandbox',
      confidence: 'high',
      deferred: 'change the code',
    })
  })

  it.each([
    { chatOnly: true, backlog: true, expected: { backlog: true } },
    { chatOnly: true, backlog: false, expected: {} },
    { chatOnly: true, backlog: 'true', expected: {} },
    { chatOnly: true, backlog: undefined, expected: {} },
    { chatOnly: false, backlog: true, expected: {} },
  ])(
    'keeps wrapped deferral low-confidence (chatOnly=$chatOnly, backlog=$backlog, expected=$expected)',
    async ({ chatOnly, backlog, expected }) => {
      const verdict = {
        verdict: 'needs-sandbox',
        confidence: 'high',
        deferred: 'read #12',
        backlog,
      }
      const client = new FakeAnthropicClient({ reply: `Here: ${JSON.stringify(verdict)}` })

      expect(
        await classifyMention(client, 'Can you summarize #12?', undefined, { chatOnly }),
      ).toEqual({
        kind: 'needs-sandbox',
        confidence: 'low',
        deferred: 'read #12',
        ...expected,
      })
    },
  )

  it('returns mixed when one part is answerable and one needs a sandbox', async () => {
    const client = new FakeAnthropicClient({
      reply: 'Here: {"verdict":"mixed","confidence":"high","deferred":"open a PR"} ok',
    })
    const result = await classifyMention(client, 'show the README and open a PR')
    expect(result).toEqual({ kind: 'mixed', confidence: 'high', deferred: 'open a PR' })
  })

  it('fails closed to needs-sandbox for a low-confidence answerable verdict (ambiguous)', async () => {
    const client = new FakeAnthropicClient({
      reply: '{"verdict":"answerable","confidence":"low"}',
    })
    const result = await classifyMention(client, 'do the thing')
    expect(result.kind).toBe('needs-sandbox')
  })

  it('fails closed to needs-sandbox on an unparseable response', async () => {
    const client = new FakeAnthropicClient({ reply: 'not json at all' })
    const result = await classifyMention(client, 'whatever')
    expect(result.kind).toBe('needs-sandbox')
  })

  it('returns error when the coordinator call fails', async () => {
    const client = new FakeAnthropicClient({ fail: true })
    const result = await classifyMention(client, 'anything')
    expect(result).toEqual({ kind: 'error' })
  })

  it('returns error when the coordinator call times out', async () => {
    const client = new FakeAnthropicClient(() => new Promise<string>(() => {}) as unknown as string)
    const result = await classifyMention(client, 'anything', 10)
    expect(result).toEqual({ kind: 'error' })
  })
})
