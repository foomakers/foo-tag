import { openSqliteStorage } from '@learnn/storage-sqlite'
import { describe, expect, it, onTestFinished } from 'vitest'
import type { StartJobRequest } from '../sandbox-provider.js'
import { AnthropicManagedAgentsSdk, type FetchLike } from './anthropic-managed-agents.js'
import { ManagedAgentsSandboxProvider } from './provider.js'

const request = {
  channelId: 'C1',
  repo: 'o/r',
  prompt: 'do the work',
  initialInput: 'thread input',
  snapshot: {
    environmentId: 'e1',
    agent: 'managed-agents',
    provider: 'anthropic',
    model: 'claude-x',
    network: { level: 'none' },
    setupScript: 'curl -f https://example.com',
    variables: [{ name: 'MODE', value: 'dev' }],
  },
} satisfies StartJobRequest
const command = "export MODE='dev'\nbash -e -c 'curl -f https://example.com'"
const call = { type: 'agent.tool_use', id: 'cmd', name: 'bash', input: { command } }
const result = { type: 'agent.tool_result', id: 'r', tool_use_id: 'cmd', is_error: false }
const idle = { type: 'session.status_idle', id: 'ready', stop_reason: { type: 'end_turn' } }
const output = (text: string) => ({
  type: 'agent.message',
  id: text,
  content: [{ type: 'text', text }],
})
const work = [output('done'), { ...idle, id: 'finished' }]

async function* stream() {
  for (const item of work) yield new TextEncoder().encode(`data: ${JSON.stringify(item)}\n\n`)
}

describe.each(['live', 'continuation'])('network setup (%s)', mode => {
  function setup(history: object[]) {
    const { ports, close } = openSqliteStorage()
    onTestFinished(close)
    const sent: string[] = []
    const fetch: FetchLike = async (url, init) => {
      const body = JSON.parse(init?.body ?? '{}')
      const event = body.events?.[0]
      if (event) sent.push(event.content?.[0].text ?? event.type)
      const data = sent.length > 1 ? [...history, ...work] : history
      return {
        ok: true,
        status: 200,
        body: url.endsWith('/stream') ? stream() : null,
        json: async () => ({
          id: 's1',
          config: body.config,
          data: url.includes('types') ? [] : data,
        }),
      }
    }
    const sdk = new AnthropicManagedAgentsSdk({
      apiKey: 'k',
      agentId: 'a',
      environmentId: 'e',
      fetch,
    })
    const provider = new ManagedAgentsSandboxProvider({
      sdk,
      resolveMount: async () => ({ commit: 'c', skills: [] }),
      cloud: { store: ports.config, logger: { info: () => {} } },
      ...(mode === 'continuation' && {
        continuation: { shouldYield: () => false, save: async () => {} },
      }),
    })
    return { provider, sent }
  }

  it.each([
    ['blocked command', [call, { ...result, is_error: true }, idle]],
    ['agent claim alone', [output('success'), idle]],
    ['unrelated command', [{ ...call, input: { command: 'true' } }, result, idle]],
    ['unrelated result', [call, { ...result, tool_use_id: 'other' }, idle]],
    [
      'background execution',
      [{ ...call, input: { command, run_in_background: true } }, result, idle],
    ],
    ['terminated session', [{ type: 'session.status_terminated', id: 'end' }]],
  ] as const)('refuses a %s before delivering work', async (_, history) => {
    const { provider, sent } = setup([...history])
    await expect(provider.startJob(request)).rejects.toThrow(/setup/)
    expect(provider.has('s1')).toBe(false)
    expect(sent).toEqual([expect.stringContaining(command), 'user.interrupt'])
    expect(sent[0]).not.toContain(request.prompt)
    expect(sent[0]).not.toContain(request.initialInput)
  })

  it('sends work only after the matching Bash result and skips the setup turn', async () => {
    const { provider, sent } = setup([call, result, output('setup only'), idle])
    const { jobId } = await provider.startJob(request)
    expect(sent).toHaveLength(2)
    expect(sent[0]).toContain(command)
    expect(sent[0]).not.toContain(request.prompt)
    expect(sent[1]).toContain(request.prompt)
    expect(sent[1]).toContain(request.initialInput)
    expect(sent[1]).not.toContain(request.snapshot.setupScript)
    await Array.fromAsync(provider.events(jobId))
    expect(await provider.result(jobId)).toMatchObject({ status: 'completed', output: 'done' })
  })
})
