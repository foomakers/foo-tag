import { expect, it } from 'vitest'
import { afterTurn, idle, message, replay, text } from './turn.fixture.js'

it.each([
  ['EOF', []],
  ['requires_action', [idle('requires_action', { event_ids: ['pending'] })]],
  ['budget_reached', [idle('budget_reached')]],
  ['retries_exhausted', [idle('retries_exhausted')]],
  ['refusal', [idle('refusal')]],
  ['unknown reason', [idle('unexpected')]],
  ['missing reason', [{ type: 'session.status_idle' }]],
  ['invalid message content', [{ type: 'agent.message', content: 'Done' }]],
  ['user input', [{ type: 'user.message', content: [{ type: 'text', text: 'Input' }] }]],
  ['unrelated event', [{ type: 'agent.thinking' }]],
] as const)('turn-control %s alone cannot complete a successful turn', async (_label, events) => {
  const turn = await replay(events)
  expect(turn.result).toMatchObject({ status: 'failed', output: '' })
  expect(turn.seen.map(event => event.type)).not.toContain('completed')
  expect(turn.receipts).toEqual([])
})

const sessionError = (type: 'retrying' | 'terminal' | 'exhausted') => ({
  type: 'session.error',
  error: { type: 'unknown_error', message: 'problem', retry_status: { type } },
})

it('turn-error recovers after a retrying session error', async () => {
  const turn = await replay([sessionError('retrying'), message(text('Done')), idle('end_turn')])
  expect(turn.result).toMatchObject({ status: 'completed', output: 'Done' })
})

it.each([
  ['budget', idle('budget_reached')],
  ['retries', idle('retries_exhausted')],
  ['refusal', idle('refusal')],
  ['exhausted error', sessionError('exhausted')],
  ['terminal error', sessionError('terminal')],
])('turn-boundary %s rejects later output and tool work', async (_label, boundary) => {
  const turn = await replay([message(text('Partial')), boundary, ...afterTurn])
  expect.soft(turn.proposals).toEqual([])
  expect.soft(turn.receipts).toEqual([])
  expect.soft(turn.seen.map(event => event.type)).not.toContain('completed')
  expect(turn.result).toMatchObject({ status: 'failed', output: 'Partial' })
})

it('turn-malformed skips invalid content and continues past invalid blocks', async () => {
  const turn = await replay([
    { type: 'agent.message', content: 'bad' },
    message(
      null,
      5,
      text('A'),
      {},
      { type: 'text', text: 17 },
      { type: 'future', text: 'noise' },
      { type: 'redacted' },
      text('B'),
    ),
    message(text('Done')),
    idle('end_turn'),
  ])
  expect(turn.result).toMatchObject({ status: 'completed', output: 'ABDone' })
})

const content = [text('noise')]
const thread = { agent_name: 'worker', session_thread_id: 'child' }
const usage = {
  input_tokens: 1,
  output_tokens: 1,
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: 0,
}
const evaluation = { iteration: 1, outcome_id: 'outcome' }
const error = { type: 'timeout_error', message: 'Workflow timed out' }
const activity = [
  { type: 'user.message', content },
  { type: 'system.message', content },
  { type: 'user.custom_tool_result', custom_tool_use_id: 'remote', content },
  { type: 'agent.tool_use', id: 'built-in', name: 'read', input: {} },
  { type: 'user.tool_confirmation', tool_use_id: 'built-in', result: 'allow' },
  { type: 'user.tool_result', tool_use_id: 'built-in', content },
  { type: 'agent.tool_result', tool_use_id: 'built-in', content },
  { type: 'agent.mcp_tool_use', id: 'mcp', name: 'list', mcp_server_name: 'files', input: {} },
  { type: 'agent.mcp_tool_result', mcp_tool_use_id: 'mcp', content },
  { type: 'agent.thread_message_received', from_session_thread_id: 'child', content },
  { type: 'agent.thread_message_sent', to_session_thread_id: 'child', content },
  { type: 'agent.thread_context_compacted' },
  { type: 'agent.thinking' },
  { type: 'session.thread_created', ...thread, workflow_run_id: null },
  { type: 'session.thread_status_running', ...thread },
  {
    type: 'session.thread_status_idle',
    ...thread,
    stop_reason: { type: 'end_turn' },
    stop_details: null,
  },
  { type: 'session.thread_status_rescheduled', ...thread },
  { type: 'session.thread_status_terminated', ...thread },
  { type: 'session.status_running' },
  { type: 'session.status_rescheduled' },
  { type: 'session.updated', title: 'Updated' },
  { type: 'session.usage', usage: { output_tokens: 3 } },
  { type: 'user.interrupt', session_thread_id: 'child' },
  {
    type: 'user.define_outcome',
    description: 'Check the answer',
    rubric: { type: 'text', content: 'Is it complete?' },
    max_iterations: 2,
    outcome_id: evaluation.outcome_id,
  },
  { type: 'span.model_request_start', id: 'model-start' },
  {
    type: 'span.model_request_end',
    model_request_start_id: 'model-start',
    model_usage: usage,
    is_error: true,
  },
  { type: 'span.outcome_evaluation_start', id: 'eval-start', ...evaluation },
  { type: 'span.outcome_evaluation_ongoing', ...evaluation },
  {
    type: 'span.outcome_evaluation_end',
    ...evaluation,
    outcome_evaluation_start_id: 'eval-start',
    result: 'needs_revision',
    explanation: 'Incomplete',
    usage,
  },
]

function workflow(
  result: { type: 'completed' | 'stopped' } | { type: 'error'; error: typeof error },
) {
  const run = { workflow_run_id: 'run' }
  const phase = { ...run, workflow_run_phase_id: 'check' }
  return [
    {
      type: 'workflow_run.created',
      ...run,
      name: 'review',
      description: null,
      phases: [{ id: 'check', name: 'Check', description: null }],
    },
    { type: 'workflow_run.status_running', ...run },
    { type: 'workflow_run.phase_started', ...phase, id: 'phase-start' },
    { type: 'workflow_run.status_idle', ...run },
    { type: 'workflow_run.status_running', ...run },
    { type: 'workflow_run.phase_ended', ...phase, phase_started_id: 'phase-start' },
    ...(result.type === 'error'
      ? [{ type: 'workflow_run.error', ...run, error: result.error }]
      : []),
    { type: 'workflow_run.status_ended', ...run, result },
  ]
}

it.each([{ type: 'completed' }, { type: 'stopped' }, { type: 'error', error }] as const)(
  'turn-thinking preserves the parent across a $type workflow',
  async result => {
    const frames = [message(text('A')), ...activity, ...workflow(result), message(text('Done'))]
    const open = await replay(frames)
    expect.soft(open.result).toMatchObject({ status: 'failed', output: 'ADone' })
    expect.soft(open.seen.map(event => event.type)).not.toContain('completed')
    expect.soft(open.receipts).toEqual([])

    const turn = await replay([...frames, idle('end_turn')])
    expect.soft(turn.receipts).toEqual([])
    expect(turn.result).toMatchObject({ status: 'completed', output: 'ADone' })
  },
)

it('terminal session.status_terminated closes without success', async () => {
  const turn = await replay([{ type: 'session.status_terminated' }, ...afterTurn])
  expect(turn.result.status).not.toBe('completed')
  expect(turn.result.output).toBe('')
  expect(turn.seen.map(event => event.type)).not.toContain('completed')
  expect(turn.proposals).toEqual([])
  expect(turn.receipts).toEqual([])
})

it.each(['session.status_terminated', 'session.deleted'])(
  'terminal-only %s cannot complete the job',
  async type => {
    const turn = await replay([{ type }])
    expect(turn.result.status).not.toBe('completed')
    expect(turn.result.output).toBe('')
    expect(turn.seen.map(event => event.type)).not.toContain('completed')
    expect(turn.receipts).toEqual([])
  },
)
