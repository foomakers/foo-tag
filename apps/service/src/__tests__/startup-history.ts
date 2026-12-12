import { expect, vi } from 'vitest'
import { begin, message, prompt, send, session, stream } from './sessions-http.js'

export const a = 'fixture-page-data'
export const b = 'fixture-page-data+two/='
export const retry = {
  id: 'evt_retry',
  processed_at: '2026-10-28T11:59:58Z',
  type: 'session.error',
  error: { type: 'model_overloaded_error', message: 'busy', retry_status: { type: 'retrying' } },
}
export const denial = {
  id: 'evt_denial',
  processed_at: '2026-10-28T11:59:59Z',
  type: 'session.error',
  error: {
    type: 'repository_authentication_error',
    message: 'Clone denied',
    retry_status: { type: 'retrying' },
  },
}

export function page(next_page: unknown, ...data: unknown[]) {
  return Response.json({ data, next_page })
}

export function transient(next: unknown, index: number) {
  return page(next, {
    ...retry,
    id: 'evt_' + index,
    processed_at: '2026-10-28T11:59:0' + index + 'Z',
  })
}

// Keep the configured service's HTTP fake for HEAD, create, stream and send.
// Script raw responses after filtering so even malformed wire rows reach the reader.
export async function history(cursors: (string | null)[], pages: (Response | Error)[]) {
  const run = begin()
  const transport = globalThis.fetch
  const reads: (string | null)[] = []
  const filters: string[][] = []
  let subscription: AbortSignal | undefined
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    const url = new URL(request.url)
    const route = request.method + ' ' + url.origin + url.pathname
    if (route === stream) subscription = request.signal
    if (route !== send.replace('POST ', 'GET ')) return transport(input, init)
    const params = url.searchParams
    filters.push([...params.getAll('types[]'), ...params.getAll('types')])
    reads.push(params.get('page'))
    // Bound a broken loop. The excess read itself must fail the trace assertion.
    const response = pages[reads.length - 1]
    if (!response) throw new Error('unexpected history read')
    if (response instanceof Error) throw response
    return response
  })
  const outcome = await run.opening
  const abortedAtOpen = subscription?.aborted
  if (outcome.ok) {
    run.frame({ type: 'agent.message', content: [{ type: 'text', text: 'review' }] })
    run.frame({
      type: 'session.status_idle',
      stop_reason: { type: 'end_turn' },
      stop_details: null,
    })
    run.drop()
    await outcome.conversation.done
  }
  expect(reads).toEqual(cursors)
  expect(filters).toEqual(cursors.map(() => ['session.error']))
  run.checkWire()
  run.anchored()
  return { ...run, outcome, abortedAtOpen }
}

type Run = Awaited<ReturnType<typeof history>>

export function blocked(run: Run) {
  expect.soft(run.routes()).not.toContain(send)
  expect.soft(run.publishCompleted).not.toHaveBeenCalled()
  expect.soft(run.state()).toEqual([false, false])
  expect(run.edits).toHaveLength(1)
  if (!run.outcome.ok) {
    expect.soft(run.abortedAtOpen).toBe(true)
    for (const field of run.edits[0]!.fields) expect.soft(field).toMatch(/couldn't start/i)
  }
  safeFields(run)
  for (const edit of run.edits) {
    expect.soft(edit.state).toEqual([false, false])
    for (const field of edit.fields) {
      expect.soft(field).toMatch(/couldn't start|interrupted/i)
      expect.soft(field).not.toMatch(/review|Run complete/)
    }
  }
}

export function startupError(run: Run) {
  blocked(run)
  expect.soft(run.outcome.ok).toBe(false)
}

function safeFields(run: Run) {
  const post = run.postMessage.mock.calls[0]![0]
  for (const field of [post.text, post.blocks[0]!.text.text, ...run.edits[0]!.fields]) {
    expect.soft(field).not.toContain(session)
    expect.soft(field).not.toContain(a)
    expect
      .soft(field)
      .not.toMatch(
        /\/sessions\/|page=|privateXYZ|wireXYZ|bodyXYZ|inputXYZ|outputXYZ|Clone denied|busy/,
      )
    expect.soft(field).not.toMatch(/unexpected token|syntaxerror|valid JSON|api\.anthropic\.com/i)
  }
}

export function published(run: Run) {
  expect(run.outcome.ok).toBe(true)
  expect(run.abortedAtOpen).toBe(false)
  expect(run.calls.filter(call => call.route === send).map(call => call.body)).toEqual([
    { events: [message(prompt)] },
  ])
  expect(run.publishCompleted).toHaveBeenCalledTimes(1)
  expect(run.edits.map(edit => edit.state)).toEqual([
    [false, false],
    [true, false],
    [true, true],
  ])
  expect(run.edits.at(-1)!.fields).toEqual(Array(2).fill('review\n\nRun complete.'))
}
