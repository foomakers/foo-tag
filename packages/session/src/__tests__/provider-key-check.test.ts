import { describe, expect, it } from 'vitest'
import { checkProviderKey } from '../providers/key-check.js'

const KEY = 'sk-sentinel-12345678'

function fakeFetch(answer: () => Response | Promise<Response>) {
  const requests: { url: string; headers: Headers; redirect: string | undefined }[] = []
  const fetcher: typeof fetch = async (url, init) => {
    requests.push({
      url: String(url),
      headers: new Headers(init?.headers),
      redirect: init?.redirect,
    })
    return answer()
  }
  return { fetcher, requests }
}

describe('provider key check', () => {
  it.each([
    ['anthropic', 'https://api.anthropic.com/v1/models', 'x-api-key', KEY],
    ['openai', 'https://api.openai.com/v1/models', 'authorization', `Bearer ${KEY}`],
    // OpenRouter's plain model list answers without a key.
    ['openrouter', 'https://openrouter.ai/api/v1/models/user', 'authorization', `Bearer ${KEY}`],
  ] as const)('lists the models of %s once with the key', async (id, url, header, value) => {
    const { fetcher, requests } = fakeFetch(() => Response.json({ data: [] }))
    expect(await checkProviderKey(id, KEY, fetcher)).toBe('accepted')
    expect(requests.map(r => [r.url, r.headers.get(header), r.redirect])).toEqual([
      [url, value, 'error'],
    ])
  })

  it.each([
    [401, 'refused'],
    [403, 'refused'],
    [429, 'unreachable'],
    [500, 'unreachable'],
  ])('reads HTTP %i as %s', async (status, verdict) => {
    const { fetcher } = fakeFetch(() => new Response('no', { status }))
    expect(await checkProviderKey('openai', KEY, fetcher)).toBe(verdict)
  })

  it('reads a network failure as unreachable', async () => {
    const { fetcher } = fakeFetch(() => Promise.reject(new TypeError(`fetch failed ${KEY}`)))
    expect(await checkProviderKey('openai', KEY, fetcher)).toBe('unreachable')
  })
})
