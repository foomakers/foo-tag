import { createServer } from 'node:http'
import { describe, expect, it, onTestFinished } from 'vitest'
import { slackChannelLookup } from '../lookup.js'

const token = 'xoxb-secret'

/** A Web API answering every call with `answer`. */
async function setup(answer: { status?: number; body?: unknown }) {
  const calls: string[] = []
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', chunk => (body += chunk))
    req.on('end', () => {
      calls.push(`${req.url} ${body}`)
      res.writeHead(answer.status ?? 200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(answer.body ?? {}))
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const close = () => new Promise<void>(resolve => server.close(() => resolve()))
  onTestFinished(close)
  const { port } = server.address() as { port: number }
  const lookup = slackChannelLookup(token, { slackApiUrl: `http://127.0.0.1:${port}/api/` })
  return { calls, lookup, close }
}

const failing = (error: string, more = {}) => ({ body: { ok: false, error, ...more } })

describe('slack channel lookup', () => {
  it('gives the name of a channel the bot is a member of', async () => {
    const { calls, lookup } = await setup({
      body: { ok: true, channel: { id: 'C01', name: 'release', is_member: true } },
    })
    expect(await lookup('C01')).toEqual({ status: 'found', name: 'release' })
    expect(calls).toEqual(['/api/conversations.info channel=C01'])
  })

  it.each([
    [
      'not a member',
      { body: { ok: true, channel: { name: 'x', is_member: false } } },
      'not-member',
    ],
    ['an unknown channel', failing('channel_not_found'), 'unknown'],
    ['a refused token', failing('invalid_auth'), 'unreachable'],
    ['a rate limit', { status: 429, body: {} }, 'unreachable'],
    ['a server error', { status: 500, body: {} }, 'unreachable'],
  ])('maps %s', async (_, answer, status) => {
    const { lookup } = await setup(answer)
    expect(await lookup('C01')).toEqual({ status })
  })

  it.each([
    ['groups:read', 'groups:read'],
    ['channels:read,groups:read,mpim:read,im:read', 'channels:read, groups:read'],
    [undefined, 'channels:read, groups:read'],
  ])('names the missing scope (needed: %s)', async (needed, scope) => {
    const { lookup } = await setup(failing('missing_scope', { needed }))
    expect(await lookup('C01')).toEqual({ status: 'missing-scope', scope })
  })

  it('is unreachable when nothing answers', async () => {
    const { lookup, close } = await setup({})
    await close()
    expect(await lookup('C01')).toEqual({ status: 'unreachable' })
  })

  it.each(['', '#release', 'release', 'D01', 'U01', '-1001', 'C01 ', 'c01'])(
    'refuses the id %j before any call',
    async id => {
      const { calls, lookup } = await setup({})
      expect(await lookup(id)).toEqual({ status: 'bad-id' })
      expect(calls).toEqual([])
    },
  )
})
