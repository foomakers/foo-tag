import { beforeEach, describe, expect, it, onTestFinished } from 'vitest'
import { assertNoKey } from '../credential-proxy/session-provision.js'
import { crm, KEY, requester, setup } from '../sandbox-connectors/__tests__/harness.js'
import { FakeManagedAgentsSdk } from '../test-utils/index.js'
import { AnthropicManagedAgentsSdk, toManagedAgentsEvent } from './anthropic-managed-agents.js'
import { ManagedAgentsSandboxProvider, type Continuation } from './provider.js'

type Options = Parameters<typeof setup>[0]
type Save = Parameters<Continuation['save']>[0]

const anonymous = { channelId: 'C1', repo: 'o/r', prompt: 'go' }
const job = { ...anonymous, requester }
const write = { id: 1, type: 'crm.create', keyed: false }
const refused = { override: { 'tools/call': () => new Response(null, { status: 502 }) } }

async function wire(options: Options = {}, continuation?: Partial<Continuation>) {
  const s = await setup(options)
  const sdk = new FakeManagedAgentsSdk()
  const saved: Save[] = []
  const provider = new ManagedAgentsSandboxProvider({
    sdk,
    resolveMount: async () => ({ commit: 'c0ffee', skills: [] }),
    connectors: s.connectors,
    ...(continuation && {
      continuation: {
        shouldYield: () => false,
        save: async state => void saved.push(state),
        pollMs: 1,
        ...continuation,
      },
    }),
  })
  onTestFinished(() => assertNoKey([sdk.opened, sdk.toolResults, saved], [KEY]))
  return { ...s, sdk, provider, saved }
}

const hosts: [string, Partial<Continuation> | undefined][] = [
  ['host', undefined],
  ['Lambda worker', {}],
]

describe('session definition', () => {
  it.each(hosts)("lists the channel's tools as custom on the %s, without mcp", async (_, c) => {
    const { sdk, provider } = await wire({}, c)
    await provider.startJob(job)
    expect(sdk.opened[0]).not.toHaveProperty('mcp')
    expect(sdk.opened[0]?.agent.tools).toEqual([
      { type: 'agent_toolset_20260401' },
      {
        type: 'custom',
        name: 'crm__get',
        description: 'Get one',
        input_schema: { type: 'object', required: ['id'] },
      },
      // The API refuses an empty description: the name stands in for it.
      {
        type: 'custom',
        name: 'crm__create',
        description: 'crm__create',
        input_schema: { type: 'object' },
      },
    ])
  })

  it('keeps the memory tool beside them', async () => {
    const { sdk, provider } = await wire()
    await provider.startJob({ ...job, proposeMemory: async () => 'posted' })
    const names = sdk.opened[0]?.agent.tools?.map(t => ('name' in t ? t.name : t.type))
    expect(names).toEqual(['agent_toolset_20260401', 'propose_memory', 'crm__get', 'crm__create'])
  })

  it.each(['without a Connector in the channel', 'without a requester'])(
    'leaves the configured agent as it is %s',
    async reason => {
      const { sdk, provider, bind } = await wire()
      if (reason.includes('Connector')) await bind([])
      await provider.startJob(reason.includes('Connector') ? job : anonymous)
      expect(sdk.opened[0]?.agent).not.toHaveProperty('tools')
    },
  )
})

describe('wire mapping', () => {
  const use = { type: 'agent.custom_tool_use', id: 't1', name: 'crm__get', input: { id: 'a' } }
  const call = { type: 'connector-call', id: 't1', name: 'crm__get', input: { id: 'a' } }

  it('maps an allowed call, and none that is not allowed or has no id', () => {
    expect(toManagedAgentsEvent({ ...use, evaluated_permission: 'allow' })).toEqual(call)
    expect(toManagedAgentsEvent({ ...use, evaluated_permission: 'deny' })).toBeNull()
    expect(toManagedAgentsEvent({ ...use, evaluated_permission: 'allow', id: '' })).toBeNull()
    expect(toManagedAgentsEvent({ ...use, evaluated_permission: 'allow', name: 7 })).toBeNull()
  })

  it('releases a call without a permission once, when the session waits for it', async () => {
    const idle = {
      type: 'session.status_idle',
      stop_reason: { type: 'requires_action', event_ids: ['t1'] },
    }
    const data = [use, { ...idle, id: 'e2' }, { ...idle, id: 'e3' }]
    const sdk = new AnthropicManagedAgentsSdk({
      ...{ apiKey: 'k', agentId: 'a', environmentId: 'e' },
      fetch: async () => ({ ok: true, status: 200, json: async () => ({ data }), body: null }),
    })
    expect((await sdk.readHistory('s')).map(e => e.event)).toEqual([null, call, null])
  })
})

describe.each(hosts)('a tool call on the %s', (_, continuation) => {
  async function run(options: Options, name: string) {
    const w = await wire(options, continuation)
    const { jobId } = await w.provider.startJob(job)
    w.sdk.emitConnectorCall(jobId, 't1', name, { id: 'acme' })
    w.sdk.emitOutput(jobId, 'after')
    w.sdk.completeSession(jobId)
    await Array.fromAsync(w.provider.events(jobId))
    return { ...w, jobId, result: await w.provider.result(jobId) }
  }

  it('is answered through the gateway once, under the run', async () => {
    const r = await run({}, 'crm__create')
    const answer = { sessionId: r.jobId, id: 't1', text: 'Acme', isError: false }
    expect(r.sdk.toolResults).toEqual([answer])
    expect(await r.integrity.getOperation(1)).toMatchObject({ runId: `run-${r.jobId}` })
    expect(r.result.status).toBe('completed')
  })

  it.each([
    ['a tool not allowed', {}, 'crm__archive', 'rejected-grant'],
    ['an upstream error', refused, 'crm__get', 'upstream-error'],
  ])('answers %s as an error and goes on', async (_name, options, tool, outcome) => {
    const r = await run(options, tool)
    expect(r.sdk.toolResults).toMatchObject([{ id: 't1', isError: true }])
    expect((await r.outcomes()).map(([, o]) => o)).toEqual([outcome])
    expect(r.result.status).toBe('completed')
    expect(r.result.output).toContain('after')
    expect(r.result).not.toHaveProperty('uncertain')
  })

  it('reports a write left uncertain with the result', async () => {
    const r = await run(refused, 'crm__create')
    expect(r.result).toMatchObject({ status: 'completed', uncertain: [write] })
  })
})

describe('a call without Connectors', () => {
  it('is refused by the service', async () => {
    const { sdk, provider } = await wire()
    const { jobId } = await provider.startJob(anonymous)
    sdk.emitConnectorCall(jobId, 't1', 'crm__get', {})
    sdk.completeSession(jobId)
    await Array.fromAsync(provider.events(jobId))
    const text = 'tool crm__get is not available'
    expect(sdk.toolResults).toEqual([{ sessionId: jobId, id: 't1', text, isError: true }])
  })
})

describe('a run continued in later invocations', () => {
  let polls = 0
  const resume = {
    ...{ answeredToolIds: [] as string[], requester },
    // A call left unanswered must fail the test, not poll forever.
    sleep: async () => {
      if (++polls > 10) throw new Error('still waiting for an answer')
    },
    shouldYield: () => true,
  }
  beforeEach(() => void (polls = 0))

  it('answers each id once, and never sends an uncertain write again', async () => {
    const { sdk, provider, server, outcomes } = await wire(refused, {})
    const { jobId } = await provider.startJob(job)
    sdk.emitConnectorCall(jobId, 't1', 'crm__create', { name: 'Acme' })
    const checkpoints: unknown[] = []
    const request = { ...resume, sessionId: jobId, shouldYield: () => checkpoints.length > 0 }
    const first = await provider.resumeJob({
      ...request,
      onCheckpoint: async c => void checkpoints.push(c),
    })
    expect(checkpoints).toEqual([
      { cursor: first.cursor, answeredToolIds: ['t1'], uncertain: [write] },
    ])
    await provider.resumeJob({ ...resume, sessionId: jobId, answeredToolIds: ['t1'] })
    expect(sdk.toolResults).toHaveLength(1)

    // The invocation died before its checkpoint: the call is made again, the write is not sent.
    checkpoints.length = 0
    await provider.resumeJob({ ...request, onCheckpoint: async c => void checkpoints.push(c) })
    expect(server.calls).toEqual(['create'])
    expect(await outcomes()).toEqual([
      ['create', 'uncertain'],
      ['create', 'not-sent'],
    ])
  })

  it('hands an uncertain write over instead of reporting it, then ends with it', async () => {
    const w = await wire(refused, { shouldYield: () => w.server.calls.length > 0 })
    const { jobId } = await w.provider.startJob(job)
    w.sdk.emitConnectorCall(jobId, 't1', 'crm__create', {})
    await Array.fromAsync(w.provider.events(jobId))
    expect(w.saved.at(-1)).toMatchObject({ yielded: true, uncertain: [write] })
    expect(await w.provider.result(jobId)).not.toHaveProperty('uncertain')

    w.sdk.completeSession(jobId)
    const { cursor = '', answeredToolIds } = w.saved.at(-1)!
    for (const who of [{ requester }, { requester: undefined }]) {
      const last = await w.provider.resumeJob({
        ...{ sessionId: jobId, cursor, answeredToolIds, uncertain: [write], ...who },
        shouldYield: () => false,
      } as Parameters<typeof w.provider.resumeJob>[0])
      expect(last).toMatchObject({ status: 'completed', uncertain: [write] })
    }
  })

  it('refuses a tool revoked between invocations before any key is read', async () => {
    const { sdk, provider, events, revoke, outcomes } = await wire({}, {})
    const { jobId } = await provider.startJob(job)
    await revoke([])
    events.length = 0
    sdk.emitConnectorCall(jobId, 't1', 'crm__create', {})
    sdk.completeSession(jobId)
    await provider.resumeJob({ ...resume, sessionId: jobId, shouldYield: () => false })
    expect(sdk.toolResults).toMatchObject([{ id: 't1', isError: true }])
    expect(events).toEqual([])
    expect(await outcomes()).toEqual([['create', 'rejected-grant']])
  })

  it('hands over before a call the deadline leaves no time for', async () => {
    const { sdk, provider, server } = await wire({}, {})
    const { jobId } = await provider.startJob(job)
    sdk.emitConnectorCall(jobId, 't1', `${crm.id}__get`, { id: 1 })
    sdk.emitConnectorCall(jobId, 't2', `${crm.id}__get`, { id: 2 })
    sdk.emitOutput(jobId, 'later')
    const relayed: string[] = []
    const request = {
      ...{ ...resume, sessionId: jobId },
      onOutput: async (text: string) => void relayed.push(text),
    }
    const first = await provider.resumeJob({
      ...request,
      shouldYield: () => server.calls.length > 0,
    })
    expect(first).toMatchObject({ status: 'yielded', answeredToolIds: ['t1'] })
    expect(first.output).not.toContain('later')

    sdk.completeSession(jobId)
    const { cursor = '', answeredToolIds } = first
    const last = await provider.resumeJob({
      ...{ ...request, cursor, answeredToolIds },
      shouldYield: () => false,
    })
    expect(last).toMatchObject({ status: 'completed', answeredToolIds: ['t1', 't2'] })
    expect(sdk.toolResults.map(r => r.id)).toEqual(['t1', 't2'])
    expect(relayed.filter(text => text === 'later')).toHaveLength(1)
  })
})

it.each(hosts)('answers the same session but records a new run on the %s', async (_, c) => {
  const { provider, sdk, integrity } = await wire({}, c)
  const keep = { key: 't', minutes: 0 }
  const { jobId: sandboxId } = await provider.startJob({ ...job, keep })
  sdk.completeTurn(sandboxId)
  await Array.fromAsync(provider.events(sandboxId))
  const resume = { sandboxId, ...(await provider.result(sandboxId)).kept }
  const next = await provider.startJob({ ...job, keep: { ...keep, resume } })
  expect(next.restored?.state).toBe('same-session')
  sdk.emitConnectorCall(sandboxId, 't2', 'crm__create', {})
  sdk.completeTurn(sandboxId)
  await Array.fromAsync(provider.events(next.jobId))
  expect(sdk.toolResults).toMatchObject([{ sessionId: sandboxId, id: 't2' }])
  expect(await integrity.getOperation(1)).toMatchObject({ runId: `run-${next.jobId}` })
})
