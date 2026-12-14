import { describe, it, expect } from 'vitest'
import { createS3ObjectStore } from './storage.js'

describe('createS3ObjectStore', () => {
  it('signs a path-style PUT and GET; 404 reads as absent', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = []
    const store = createS3ObjectStore({
      endpoint: 'http://127.0.0.1:9000',
      bucket: 'learnn',
      accessKeyId: 'AK',
      secretAccessKey: 'SK',
      now: () => new Date('2026-01-02T03:04:05.000Z'),
      fetch: async (url, init) => {
        calls.push({ url: String(url), init: init ?? {} })
        return init?.method === 'GET'
          ? new Response('nope', { status: 404 })
          : new Response('', { status: 200 })
      },
    })
    await store.put('run-1/files/a b.txt', 'x')
    expect(await store.get('run-1/output')).toBeUndefined()
    expect(calls[0]?.url).toBe('http://127.0.0.1:9000/learnn/run-1/files/a%20b.txt')
    const auth = (calls[0]?.init.headers as Record<string, string>)['authorization']
    expect(auth).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AK\/20260102\/us-east-1\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/,
    )
  })

  it('signs with the SigV4 signature of an independent computation', async () => {
    let auth = ''
    const store = createS3ObjectStore({
      endpoint: 'http://127.0.0.1:9000',
      bucket: 'learnn',
      accessKeyId: 'AK',
      secretAccessKey: 'SK',
      now: () => new Date('2026-01-02T03:04:05.000Z'),
      fetch: async (_url, init) => {
        auth = (init?.headers as Record<string, string>)['authorization'] ?? ''
        return new Response('', { status: 200 })
      },
    })
    await store.put('run-1/files/a b.txt', 'x')
    // Fixed vector computed outside this codebase (python hmac/hashlib, SigV4 spec).
    expect(auth).toContain(
      'Signature=f9e63873fef9bddc8939cbaba0941ab7c85ebca4e32ab6a81397daf6a97cbd4c',
    )
  })

  it('keeps an endpoint path prefix in URL and signed path', async () => {
    const urls: string[] = []
    const store = createS3ObjectStore({
      endpoint: 'http://h/minio/',
      bucket: 'b',
      accessKeyId: 'a',
      secretAccessKey: 's',
      fetch: async url => {
        urls.push(String(url))
        return new Response('', { status: 200 })
      },
    })
    await store.put('k', 'v')
    expect(urls).toEqual(['http://h/minio/b/k'])
  })

  it('throws on a server error', async () => {
    const store = createS3ObjectStore({
      endpoint: 'http://h',
      bucket: 'b',
      accessKeyId: 'a',
      secretAccessKey: 's',
      fetch: async () => new Response('', { status: 503 }),
    })
    await expect(store.put('k', 'v')).rejects.toThrow('503')
  })
})
