import { describe, expect, it } from 'vitest'
import { clientProbes } from '../probes.js'

const config = {
  slack: { botToken: 'xoxb-secret' },
  telegram: { botToken: '1:secret' },
} as unknown as Parameters<typeof clientProbes>[0]

function setup(answer: (url: string) => Promise<Response>) {
  const calls: string[] = []
  const probes = clientProbes(config, async (url, init) => {
    calls.push(`${init?.method ?? 'GET'} ${String(url)}`)
    expect(init?.signal).toBeInstanceOf(AbortSignal)
    return answer(String(url))
  })
  return { calls, run: () => Promise.all(probes.map(async p => [p.client, await p.check()])) }
}

describe('chat client probes (#160)', () => {
  it('asks Slack auth.test and Telegram getMe', async () => {
    const { calls, run } = setup(async () => Response.json({ ok: true }))
    expect(await run()).toEqual([
      ['Slack', true],
      ['Telegram', true],
    ])
    expect(calls).toEqual([
      'POST https://slack.com/api/auth.test',
      'POST https://api.telegram.org/bot1:secret/getMe',
    ])
  })

  it('fails only the client that refuses or does not answer, never throwing', async () => {
    const { run } = setup(async url => {
      if (url.includes('telegram')) throw new Error(`cannot reach ${url}`)
      return Response.json({ ok: false, error: 'invalid_auth' })
    })
    expect(await run()).toEqual([
      ['Slack', false],
      ['Telegram', false],
    ])
  })

  it('probes only the configured clients', () => {
    const { slack } = config
    const probes = clientProbes({ slack } as typeof config, async () => Response.json({}))
    expect(probes.map(p => p.client)).toEqual(['Slack'])
  })
})
