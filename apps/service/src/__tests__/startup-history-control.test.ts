import { expect, it } from 'vitest'
import { message, mount, prompt, send, session, stream } from './sessions-http.js'
import {
  a,
  b,
  blocked,
  denial,
  history,
  page,
  published,
  retry,
  startupError,
  transient,
} from './startup-history.js'

it('H5 rejects a non-array history', async () => {
  startupError(await history([null], [Response.json({ data: {}, next_page: null })]))
})

it.each([null, {}, { type: 42, retry_status: { type: 'retrying' } }])(
  'H5 blocks unreadable nested error %j',
  async error => {
    blocked(await history([null], [page(null, { type: 'session.error', error })]))
  },
)

it('H6 permits an ordinary retry', async () => {
  published(await history([null], [page(null, retry)]))
})

it('H6 blocks a retrying repository denial', async () => {
  blocked(await history([null], [page(null, retry, denial)]))
})

const statuses = [
  { type: 'terminal' },
  { type: 'exhausted' },
  undefined,
  null,
  'retrying',
  {},
  { type: 42 },
  { type: 'unknown' },
  { type: 'retrying ' },
]
it.each([retry, denial].flatMap(row => statuses.map(retry_status => ({ row, retry_status }))))(
  'H6 blocks $row.error.type with retry_status $retry_status after a transient event',
  async ({ row, retry_status }) => {
    const error = { ...row.error, retry_status }
    blocked(await history([null], [page(null, { ...retry, id: 'evt_first' }, { ...row, error })]))
  },
)

it.each([undefined, '', 42])('P2 refuses invalid cursor %j', async cursor => {
  startupError(await history([null], [transient(cursor, 0)]))
})

it('P2 aborts an immediate self-loop', async () => {
  startupError(await history([null, a], [a, a].map(transient)))
})

it('P3 publishes with empty history', async () => {
  published(await history([null], [page(null)]))
})

it('P3 publishes after a single retry', async () => {
  published(await history([null], [transient(null, 0)]))
})

it('P3 follows two distinct opaque cursors afresh on each startup', async () => {
  for (let i = 0; i < 2; i++) published(await history([null, a, b], [a, b, null].map(transient)))
})

it('P3 reuses identical cursors on the same SDK and session', async () => {
  const { AnthropicManagedAgentsSdk } = await import('@learnn/execution')
  const trace: unknown[] = []
  const sdk = new AnthropicManagedAgentsSdk({
    apiKey: 'fixture',
    agentId: mount.agent,
    environmentId: mount.environment_id,
    fetch: async (url, init) => {
      const route = init?.method + ' ' + url
      if (route === stream) return new Response('')
      if (route === send) {
        trace.push(JSON.parse(init!.body!))
        return Response.json({ data: [] })
      }
      expect(route.split('?')[0]).toBe(send.replace('POST ', 'GET '))
      const params = new URL(url).searchParams
      expect(params.get('types[]') ?? params.get('types')).toBe('session.error')
      trace.push(params.get('page'))
      if (trace.length > 3) throw new Error('unexpected history read')
      return transient([a, b, null][trace.length - 1], trace.length)
    },
  })
  for (let turn = 0; turn < 2; turn++) {
    await sdk.startTurn(session, prompt)
    expect(trace).toEqual([null, a, b, { events: [message(prompt)] }])
    trace.length = 0
  }
})

it('P4 still catches a third-page checkout denial', async () => {
  blocked(await history([null, a, b], [transient(a, 0), transient(b, 1), page(null, denial)]))
})
