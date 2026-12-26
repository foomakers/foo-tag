/** Scripted provider streams: the wire formats pi 1.4.0 reads, with no provider behind them. */
type Turn = { text: string } | { tool: string; input: object }

const sse = (events: { type: string }[]) =>
  new Response(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream' },
  })

function responsesItem(turn: Turn) {
  if ('text' in turn) {
    const part = { type: 'output_text', annotations: [] }
    const message = { type: 'message', id: 'msg_1', role: 'assistant', status: 'completed' }
    const at = { output_index: 0, item_id: 'msg_1', content_index: 0 }
    return {
      item: { ...message, content: [{ ...part, text: turn.text }] },
      added: { ...message, content: [] },
      deltas: [
        { type: 'response.content_part.added', ...at, part: { ...part, text: '' } },
        { type: 'response.output_text.delta', ...at, delta: turn.text },
      ],
    }
  }
  const call = { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: turn.tool }
  const args = JSON.stringify(turn.input)
  const at = { output_index: 0, item_id: 'fc_1' }
  return {
    item: { ...call, arguments: args, status: 'completed' },
    added: { ...call, arguments: '' },
    deltas: [{ type: 'response.function_call_arguments.delta', ...at, delta: args }],
  }
}

/** One generation of the Responses API (OpenAI, OpenRouter): 10 tokens in, 5 out. */
export function responsesTurn(model: string, turn: Turn): Response {
  const { item, added, deltas } = responsesItem(turn)
  const usage = {
    input_tokens: 10,
    input_tokens_details: { cached_tokens: 4 },
    output_tokens: 5,
    total_tokens: 15,
  }
  const response = { id: 'resp_1', object: 'response', model }
  return sse([
    { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
    { type: 'response.output_item.added', output_index: 0, item: added },
    ...deltas,
    { type: 'response.output_item.done', output_index: 0, item },
    {
      type: 'response.completed',
      response: { ...response, status: 'completed', output: [item], usage },
    },
  ] as { type: string }[])
}

/** One generation of the Anthropic Messages API: 10 tokens in, 5 out. */
export function anthropicTurn(model: string, turn: Turn): Response {
  const block =
    'text' in turn
      ? { type: 'text', text: '' }
      : { type: 'tool_use', id: 'toolu_1', name: turn.tool, input: {} }
  const delta =
    'text' in turn
      ? { type: 'text_delta', text: turn.text }
      : { type: 'input_json_delta', partial_json: JSON.stringify(turn.input) }
  const message = {
    id: 'msg_1',
    type: 'message',
    role: 'assistant',
    model,
    content: [],
    stop_reason: null,
    stop_sequence: null,
    usage: { input_tokens: 10, output_tokens: 0 },
  }
  return sse([
    { type: 'message_start', message },
    { type: 'content_block_start', index: 0, content_block: block },
    { type: 'content_block_delta', index: 0, delta },
    { type: 'content_block_stop', index: 0 },
    {
      type: 'message_delta',
      delta: { stop_reason: 'text' in turn ? 'end_turn' : 'tool_use', stop_sequence: null },
      usage: { output_tokens: 5 },
    },
    { type: 'message_stop' },
  ] as { type: string }[])
}
