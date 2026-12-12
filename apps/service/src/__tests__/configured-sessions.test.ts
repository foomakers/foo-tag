import { expect, it, vi } from 'vitest'
import { toManagedAgentsEvent } from '../../../../packages/execution/src/managed-agents/anthropic-managed-agents.js'
import { expectProgressBody } from './progress-body.js'
import {
  begin,
  type Options,
  session,
  create,
  interrupt,
  message,
  mount,
  open,
  prompt,
  send,
  stream,
} from './sessions-http.js'

const text = (value: string) => ({ type: 'text', text: value })
const output = (value: string) => ({ type: 'agent.message', content: [text(value)] })
const idle = (type: string) => ({
  type: 'session.status_idle',
  stop_reason: type === 'requires_action' ? { type, event_ids: ['evt_tool'] } : { type },
  stop_details: null,
})
const done = idle('end_turn')
const error = (status: string, detail: { type: string } = { type: 'model_overloaded_error' }) => ({
  type: 'session.error',
  error: { ...detail, message: 'busy', retry_status: { type: status } },
})

async function live(options: Options = {}) {
  const run = await open(options)
  expect(run.routes().slice(1)).toEqual([create, stream, send])
  run.checkWire()
  expect(run.calls.slice(1).map(c => c.body)).toEqual([
    mount,
    undefined,
    { events: [message(prompt)] },
  ])
  if (!run.outcome.ok) throw new Error(run.outcome.notice)
  expect(run.outcome.conversation.jobId).toBe(session)
  run.frame(message(prompt))
  run.frame({ type: 'session.status_running' })
  return { ...run, ...run.outcome.conversation }
}

it.each(['docker', 'dockerGlobal', 'dockerUnrelated'] as const)(
  'S1 selection refuses %s without a session request',
  async selection => {
    const run = await open({ selection })
    expect(run.outcome.ok).toBe(false)
    expect(run.calls).toEqual([])
    run.unpublished(/couldn't start.*docker-pi/i)
  },
)

it.each([{}, { selection: 'global' }, { selection: 'unrelated' }] as const)(
  'S1 streams before idle and completes only after verification and publication %j',
  async options => {
    const run = await live(options)
    run.frame({ type: 'agent.thinking' })
    run.frame({ type: 'agent.message', content: [{ type: 'redacted' }] })
    run.frame({ type: 'future.event', text: 'ignore' })
    run.frame({ type: 'agent.message', content: [{ type: 'text', text: 17 }] })
    run.frame({
      type: 'agent.message',
      content: [text('café'), { type: 'redacted' }, text(' noir')],
    })
    await vi.waitFor(() => expect(run.edits).toHaveLength(1))
    for (const field of run.edits[0]!.fields) expectProgressBody(field, 'café noir')
    run.frame(output(' ready'))
    await vi.waitFor(() => expect(run.edits).toHaveLength(2))
    expect(run.state()).toEqual([false, false])
    run.frame(done)
    await run.done
    run.anchored()
    expect(run.routes().slice(1)).toEqual([create, stream, send])
    expect(run.edits.map(e => e.state)).toEqual([
      [false, false],
      [false, false],
      [true, false],
      [true, true],
    ])
    for (const edit of run.edits.slice(1, 3))
      for (const field of edit.fields) expectProgressBody(field, 'café noir ready')
    for (const field of run.edits[3]!.fields) expect(field).toBe('café noir ready\n\nRun complete.')
  },
)

it('S2 sends follow-ups exactly once and reports a refused event', async () => {
  const run = await live()
  expect(await run.send('next')).toEqual({ ok: true })
  run.refuseInput()
  expect(await run.send('another')).toMatchObject({ ok: false })
  expect(run.calls.slice(4).map(c => [c.route, c.body])).toEqual([
    [send, { events: [message('next')] }],
    [send, { events: [message('another')] }],
  ])
  run.checkWire()
  run.drop()
  await run.done
  expect((await run.send('late')).ok).toBe(false)
  expect(run.calls).toHaveLength(6)
})

it.each([false, true])(
  'S3 cancellation after startup post rejection has no recovery anchor, interrupt refused %s',
  async refuseInterrupt => {
    const post = Promise.withResolvers<{ ts: string }>()
    const run = begin({ post: post.promise, refuseInterrupt })
    const rejected = expect(run.opening).rejects.toBe(run.slackError)
    try {
      await vi.waitFor(() => expect(run.routes().slice(1)).toEqual([create, stream, send]))
    } finally {
      post.reject(run.slackError)
      await rejected
    }
    expect(run.routes().slice(1)).toEqual([create, stream, send, send])
    expect(run.calls.slice(3).map(c => c.body)).toEqual([
      { events: [message(prompt)] },
      { events: [interrupt] },
    ])
    run.checkWire()
    run.anchored(false)
    expect(run.edits).toEqual([])
    expect(run.publishCompleted).not.toHaveBeenCalled()
    expect(run.state()).toEqual([false, false])
  },
)

it.each([false, true])(
  'S3 interrupts once after Slack rejects a preview, interrupt refused %s',
  async refuseInterrupt => {
    const run = await live({ reject: 'edit', refuseInterrupt })
    const rejected = expect(run.done).rejects.toBe(run.slackError)
    run.frame(output('partial'))
    await vi.waitFor(() => expect(run.calls).toHaveLength(5))
    expect(run.calls[4]).toMatchObject({ route: send, body: { events: [interrupt] } })
    run.checkWire()
    await rejected
    expect(run.calls).toHaveLength(5)
    run.unpublished(/interrupt/i)
    expect(run.edits).toHaveLength(2)
    for (const field of run.edits[1]!.fields)
      expect(field).toBe('Sandbox progress was interrupted.')
  },
)

it.each(['ANTHROPIC_AGENT_ID', 'ANTHROPIC_ENVIRONMENT_ID'])(
  'S4 refuses missing %s',
  async missing => {
    const run = await open({ missing })
    expect(run.outcome.ok).toBe(false)
    expect(run.routes().every(route => route.startsWith('GET https://api.github.com/'))).toBe(true)
    run.unpublished(/couldn't start/i)
  },
)

it.each([{ reject: 'create' }, { id: 19 }, { id: '' }, { id: '  ' }] as const)(
  'S5 refuses invalid session setup %j',
  async options => {
    const run = await open(options)
    expect(run.routes().slice(1)).toEqual([create])
    run.checkWire()
    expect(run.outcome.ok).toBe(false)
    run.unpublished(/couldn't start/i)
  },
)

it.each(['stream', 'bodyless', 'send', 'race'] as const)(
  'S6 handshake surfaces %s rejection',
  async reject => {
    const run = await open({ reject })
    if (run.outcome.ok) await run.outcome.conversation.done
    run.checkWire()
    const noReader = reject === 'stream' || reject === 'bodyless'
    const expected = noReader ? [create, stream] : [create, stream, send]
    if (!noReader) expect(run.calls[3]?.body).toEqual({ events: [message(prompt)] })
    expect(run.routes().slice(1, expected.length + 1)).toEqual(expected)
    expect(run.calls.length).toBeLessThanOrEqual(expected.length + 2)
    for (const extra of run.calls.slice(expected.length + 1))
      expect(extra).toMatchObject({ route: send, body: { events: [interrupt] } })
    run.unpublished(/couldn't start|interrupt/i)
  },
)

async function partial() {
  const run = await live()
  run.frame(output('partial'))
  await vi.waitFor(() => expect(run.edits).toHaveLength(1))
  return run
}

async function terminal(run: Awaited<ReturnType<typeof partial>>, reason: RegExp) {
  await run.done
  run.unpublished(reason)
  expect(run.edits).toHaveLength(2)
  for (const field of run.edits[1]!.fields) expect(field).toContain('partial')
}

it.each(['requires_action', 'budget_reached', 'refusal', 'retries_exhausted'])(
  'S7 never publishes on idle %s even with the connection open',
  async reason => {
    const run = await partial()
    run.frame(idle(reason))
    await terminal(run, /interrupt|stopped/i)
  },
)

const invalidStops = [
  { type: 'session.deleted' },
  { type: 'session.status_terminated' },
  { type: 'session.status_idle' },
  { type: 'session.status_idle', stop_reason: null },
  { type: 'session.status_idle', stop_reason: 'end_turn' },
  { type: 'session.status_idle', stop_reason: {} },
  idle('future_reason'),
]

it.each(invalidStops)('S8 invalidStop maps %j to an interruption', event => {
  expect(toManagedAgentsEvent(event)).toMatchObject({ type: 'failed' })
})

it.each([error('terminal'), error('exhausted'), ...invalidStops])(
  'S8 preserves partial text without EOF on %j',
  async event => {
    const run = await partial()
    run.frame(event)
    await terminal(run, /interrupt/i)
  },
)

it.each(['corrupt', 'drop', 'readError'] as const)(
  'S8 stream preserves partial text on %s',
  async reason => {
    const run = await partial()
    run[reason]()
    await terminal(run, /interrupt/i)
  },
)

const childInterrupt = { ...interrupt, session_thread_id: 'sthr_worker' }
const nullInterrupt = { ...interrupt, session_thread_id: null }

it('S9 terminal stopped survives replay for null and omitted thread IDs', async () => {
  expect
    .soft([nullInterrupt, interrupt, childInterrupt].map(toManagedAgentsEvent))
    .toEqual([{ type: 'stopped' }, { type: 'stopped' }, null])
  for (const event of [nullInterrupt, interrupt]) await expectTerminal(event, 'stopped', /stopped/i)
})

it.each([
  { event: error('terminal'), status: 'failed', notice: /interrupt/i },
  { event: done, status: 'completed', notice: /complete/i },
])(
  'S9 terminal $status survives replay, conflicting frames and stale text',
  ({ event, status, notice }) => expectTerminal(event, status, notice),
)

async function expectTerminal(event: { type: string }, status: string, notice: RegExp) {
  const run = await partial()
  run.frame({
    ...done,
    type: 'session.thread_status_idle',
    session_thread_id: 'sthr_child',
    agent_name: 'child',
  })
  run.frame(childInterrupt)
  run.frame({
    type: 'session.thread_status_terminated',
    session_thread_id: 'sthr_worker',
    agent_name: 'worker',
  })
  run.frame(output(' parent'))
  await vi.waitFor(() => expect(run.edits).toHaveLength(2))
  expect(run.state()).toEqual([false, false])
  for (const field of run.edits[1]!.fields) expectProgressBody(field, 'partial parent')
  expect(run.publishCompleted).not.toHaveBeenCalled()
  const first = { ...event, id: 'evt_terminal' }
  run.frame(first)
  run.frame(first)
  run.frame(output(' stale'))
  run.frame(done)
  run.frame(interrupt)
  run.frame(error('terminal'))
  await run.done
  const result = { jobId: session, status, output: 'partial parent' }
  expect(await run.result()).toEqual(result)
  run.anchored()
  if (status === 'completed') {
    expect(run.publishCompleted).toHaveBeenCalledExactlyOnceWith(
      result,
      expect.anything(),
      expect.anything(),
    )
    expect(run.edits.map(e => e.state)).toEqual([
      [false, false],
      [false, false],
      [true, false],
      [true, true],
    ])
    for (const field of run.edits[3]!.fields) expect(field).toBe('partial parent\n\nRun complete.')
  } else {
    run.unpublished(notice)
    expect(run.edits).toHaveLength(3)
    for (const field of run.edits[2]!.fields) expect(field).toContain('partial parent')
  }
  expect((await run.send('late')).ok).toBe(false)
  expect(run.routes().slice(1)).toEqual([create, stream, send])
  expect(await run.result()).toEqual(result)
}

const errors = [
  { type: 'model_overloaded_error' },
  { type: 'model_rate_limited_error' },
  { type: 'model_request_failed_error' },
  { type: 'unknown_error' },
  { type: 'mcp_connection_failed_error', mcp_server_name: 'tools' },
  { type: 'mcp_authentication_failed_error', mcp_server_name: 'tools' },
  { type: 'billing_error' },
  { type: 'credential_host_unreachable_error', credential_id: 'cred_test', vault_id: 'vlt_test' },
]

it.each(errors)('S10 automaticRetry ignores retrying $type', detail => {
  expect(toManagedAgentsEvent(error('retrying', detail))).toBeNull()
})

it.each(errors)('S10 retrying $type leaves the stream live', async detail => {
  const run = await partial()
  run.frame(error('retrying', detail))
  run.frame({ type: 'session.status_rescheduled' })
  run.frame({ type: 'session.status_running' })
  run.frame(output(' recovered'))
  run.frame(done)
  await run.done
  run.anchored()
  expect(run.edits.at(-1)?.state).toEqual([true, true])
  for (const field of run.edits.at(-1)!.fields)
    expect(field).toBe('partial recovered\n\nRun complete.')
})

it.each(errors.flatMap(detail => ['terminal', 'exhausted'].map(status => ({ detail, status }))))(
  'S10 retry stops on $detail.type $status despite later success',
  async ({ detail, status }) => {
    const run = await partial()
    run.frame(error(status, detail))
    run.frame(output(' stale'))
    run.frame(done)
    await terminal(run, /interrupt/i)
    expect(await run.result()).toEqual({ jobId: session, status: 'failed', output: 'partial' })
  },
)

const repositoryErrors = ['authentication', 'forbidden', 'not_found', 'clone', 'checkout'].flatMap(
  reason =>
    [mount.resources[0]!.url, null].map(repository_url => ({
      type: 'repository_' + reason + '_error',
      repository_url,
    })),
)

const fatal = [
  ...errors.flatMap(detail => ['terminal', 'exhausted'].map(status => error(status, detail))),
  ...repositoryErrors.map(detail => error('retrying', detail)),
]
it.each(fatal)('fatalMapping rejects %j', event => {
  expect(toManagedAgentsEvent(event)).toMatchObject({ type: 'failed' })
})

it.each(repositoryErrors)(
  'S11 repository $type ($repository_url) prevents publication despite retrying',
  async detail => {
    const run = await live()
    run.frame(error('retrying', detail))
    run.frame(output('without repository'))
    run.frame(done)
    await run.done
    run.unpublished(/interrupt/i)
    expect(run.edits).toHaveLength(1)
    expect(await run.result()).toEqual({ jobId: session, status: 'failed', output: '' })
  },
)

it('S12 redacted-only output may finish without a preview', async () => {
  const run = await live()
  run.frame({ type: 'agent.message', content: [{ type: 'redacted' }] })
  run.frame(done)
  await run.done
  run.anchored()
  expect(run.edits.map(e => e.state)).toEqual([
    [true, false],
    [true, true],
  ])
  for (const field of run.edits[1]!.fields)
    expect(field).toBe('The run finished with no structured output to report.\n\nRun complete.')
})
