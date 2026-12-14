import { it } from 'vitest'
import { interrupt, message, session } from './sessions-http.js'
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

it.each([{ error: denial.error }, { ...denial, type: undefined }])(
  'H1 refuses a checkout denial missing its envelope type %#',
  async row => {
    blocked(await history([null], [page(null, row)]))
  },
)

it.each(
  [null, 42, 'session.error', [], { ...denial, type: 'agent.message' }, { ...denial, type: 1 }].map(
    row => ({ row }),
  ),
)('H2 refuses unreadable filtered row $row', async ({ row }) => {
  blocked(await history([null], [page(null, row)]))
})

it.each([
  { type: 'session.status_running' },
  message('inputXYZ'),
  { ...message('outputXYZ'), type: 'agent.message' },
  interrupt,
  { type: 'session.status_idle', stop_reason: { type: 'end_turn' }, stop_details: null },
])('H2 rejects a decodable $type in filtered history', async event => {
  const row = { id: retry.id, processed_at: retry.processed_at, ...event }
  blocked(await history([null], [page(null, row)]))
})

it('H2-live accepts output and end_turn on the live stream', async () => {
  published(await history([null], [page(null)]))
})

it('H3 checks beyond the first retry on one page', async () => {
  blocked(await history([null], [page(null, retry, null)]))
})

it('H3 stops on a bad row before following another cursor', async () => {
  blocked(await history([null, a], [transient(a, 0), page(b, { error: denial.error })]))
})

it('H3 rejects null at the end of a three-page history', async () => {
  blocked(await history([null, a, b], [transient(a, 0), transient(b, 1), page(null, null)]))
})

it.each(['', '  '])('H4 rejects blank retry error type %j', async type => {
  const row = { ...retry, error: { ...retry.error, type } }
  blocked(await history([null], [page(null, row)]))
})

it.each([
  { name: 'H4-leading', type: ' ' + denial.error.type },
  { name: 'H4-padded', type: '\t' + denial.error.type + ' ' },
  { name: 'H4-control-trailing', type: denial.error.type + ' ' },
  { name: 'H4-control-missing', type: undefined },
])('$name blocks retrying denial with type $type', async ({ type }) => {
  const row = { ...denial, error: { ...denial.error, type } }
  blocked(await history([null], [page(null, row)]))
})

it.each(
  [
    [a, b, a],
    [a, b, 'third', b],
    [a, b, 'third', a],
  ].map(chain => ({ chain })),
)('P1 rejects a repeated cursor in $chain before requesting it again', async ({ chain }) => {
  startupError(await history([null, ...chain.slice(0, -1)], chain.map(transient)))
})

it('P1 rejects a cycle through empty pages before re-reading A', async () => {
  startupError(await history([null, a, b], [page(a), page(b), page(a)]))
})

it('P1-clean follows empty pages until clean exhaustion', async () => {
  published(await history([null, a, b], [page(a), page(b), page(null)]))
})

it('P1-denied blocks a denial after empty pages', async () => {
  blocked(await history([null, a, b], [page(a), page(b), page(null, denial)]))
})

it.each([1, 2])('S1 suppresses malformed JSON details on page %i', async n => {
  const bad = new Response('privateXYZ', { headers: { 'content-type': 'application/json' } })
  startupError(await history([null, a].slice(0, n), [transient(a, 0), bad].slice(-n)))
})

it.each([1, 2])('S2 suppresses HTTP 403 details on page %i', async n => {
  const forbidden = Response.json({ message: 'bodyXYZ' }, { status: 403 })
  startupError(await history([null, a].slice(0, n), [transient(a, 0), forbidden].slice(-n)))
})

it.each([1, 2])('S3 suppresses transport details on page %i', async n => {
  const error = new Error('wireXYZ')
  startupError(await history([null, a].slice(0, n), [transient(a, 0), error].slice(-n)))
})

it('S3-page suppresses malformed continuation data', async () => {
  const bad = Response.json({ data: { message: 'bodyXYZ' }, next_page: null })
  startupError(await history([null, a], [transient(a, 0), bad]))
})

it('S3-cursor suppresses invalid continuation cursor details', async () => {
  startupError(await history([null, a], [transient(a, 0), page({ cursor: 'privateXYZ' })]))
})

it('S3-repeat suppresses a repeated continuation cursor', async () => {
  startupError(await history([null, a], [page(a), page(a)]))
})

it('S3-blocked suppresses details of an unreadable error after a cursor', async () => {
  const error = { message: 'privateXYZ', retry_status: { type: 'retrying' } }
  blocked(await history([null, a], [transient(a, 0), page(null, { ...denial, error })]))
})

it('S3-blocked suppresses provider details on a late checkout denial', async () => {
  const error = {
    ...denial.error,
    message: 'bodyXYZ /v1/sessions/' + session + '/events?page=' + a,
  }
  blocked(await history([null, a], [transient(a, 0), page(null, { ...denial, error })]))
})
