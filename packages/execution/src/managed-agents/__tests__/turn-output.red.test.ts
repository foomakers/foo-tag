import { expect, it } from 'vitest'
import { toManagedAgentsEvent } from '../anthropic-managed-agents.js'
import { afterTurn, idle, message, replay, request, text, toolCall } from './turn.fixture.js'

it('turn-receipt returns Done after a posted memory receipt and end_turn', async () => {
  const second = { ...toolCall, id: 'tool-b', input: { change: 'Use ISO dates' } }
  const match = { ...request('missing', toolCall.id, second.id), id: 'matched-action' }
  const turn = await replay([
    toolCall,
    second,
    request('missing'),
    match,
    request(second.id),
    request(toolCall.id, second.id),
    message(text('Done')),
    idle('end_turn'),
    ...afterTurn,
  ])
  expect.soft(turn.receiptFrames).toEqual([match.id, match.id])
  expect.soft(turn.proposals).toHaveLength(2)
  expect.soft(turn.proposals).toEqual(expect.arrayContaining([toolCall.input, second.input]))
  const expectedReceipts = [toolCall.id, second.id].map(id => ({
    events: [
      { type: 'user.custom_tool_result', custom_tool_use_id: id, content: [text('posted')] },
    ],
  }))
  expect.soft(turn.receipts).toHaveLength(2)
  expect.soft(turn.receipts).toEqual(expect.arrayContaining(expectedReceipts))
  expect(turn.result).toMatchObject({ status: 'completed', output: 'Done' })
})

it('turn-blocks preserves visible block and message order through interrupted EOF', async () => {
  const turn = await replay([
    message(text('A'), { type: 'redacted' }, text('B')),
    message(text('C')),
  ])
  expect(turn.result).toMatchObject({ status: 'failed', output: 'ABC' })
})

it('turn-empty completes a turn with empty and redacted-only messages', async () => {
  const turn = await replay([message(), message({ type: 'redacted' }), idle('end_turn')])
  expect(turn.result).toMatchObject({ status: 'completed', output: '' })
})

it('turn-resume continues past requires_action and stops consuming at end_turn', async () => {
  const turn = await replay([
    toolCall,
    idle('requires_action', { event_ids: [toolCall.id] }),
    message(text('Done')),
    idle('end_turn'),
    ...afterTurn,
  ])
  expect(turn.proposals).toEqual([toolCall.input])
  expect(turn.result).toMatchObject({ status: 'completed', output: 'Done' })
  expect(turn.seen.at(-1)).toEqual({ type: 'completed', jobId: turn.result.jobId })
})

it('turn-empty completes exactly once when end_turn is first', async () => {
  const turn = await replay([idle('end_turn'), ...afterTurn])
  expect(turn.result).toMatchObject({ status: 'completed', output: '' })
  expect(turn.seen).toEqual([{ type: 'completed', jobId: turn.result.jobId }])
  expect(turn.proposals).toEqual([])
  expect(turn.receipts).toEqual([])
})

const mixed = message(text('A'), { type: 'redacted' }, text('B'))
const final = idle('end_turn')

it('turn-blocks maps buffered SDK messages and parent completion directly', () => {
  expect(
    [mixed, message(text('C')), final].map((event, index) =>
      toManagedAgentsEvent({
        id: 'event-' + index,
        processed_at: '2026-12-11T00:00:00Z',
        ...event,
      }),
    ),
  ).toEqual([{ type: 'output', text: 'AB' }, { type: 'output', text: 'C' }, { type: 'completed' }])
})

it('pending-tool-call leaves an unrequested SDK tool call undispatched', async () => {
  const turn = await replay([toolCall, request('missing')])
  expect(turn.proposals).toEqual([])
  expect(turn.receipts).toEqual([])
  expect(turn.result).toMatchObject({ status: 'failed', output: '' })
})
