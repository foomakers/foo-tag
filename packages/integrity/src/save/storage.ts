import { createHash, createHmac } from 'node:crypto'

/** Object storage the save archives into (S3-compatible; MinIO locally). */
export interface ObjectStore {
  put(key: string, body: string): Promise<void>
  /** `undefined` when the object does not exist. */
  get(key: string): Promise<string | undefined>
}

/** In-memory store for tests and fakes. */
export class InMemoryObjectStore implements ObjectStore {
  readonly objects = new Map<string, string>()
  async put(key: string, body: string): Promise<void> {
    this.objects.set(key, body)
  }
  async get(key: string): Promise<string | undefined> {
    return this.objects.get(key)
  }
}

export interface S3Config {
  readonly endpoint: string
  readonly bucket: string
  readonly accessKeyId: string
  readonly secretAccessKey: string
  readonly region?: string
  readonly fetch?: typeof fetch
  readonly now?: () => Date
}

const hex = (data: string) => createHash('sha256').update(data, 'utf8').digest('hex')
const hmac = (key: string | Buffer, data: string) => createHmac('sha256', key).update(data).digest()
const encodeKey = (key: string) =>
  key
    .split('/')
    .map(part =>
      encodeURIComponent(part).replace(
        /[!'()*]/g,
        c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
      ),
    )
    .join('/')

function sign(config: S3Config, host: string, req: { method: string; path: string; body: string }) {
  const { method, path, body } = req
  const region = config.region ?? 'us-east-1'
  const amzDate = (config.now?.() ?? new Date()).toISOString().replace(/[:-]|\.\d{3}/g, '')
  const day = amzDate.slice(0, 8)
  const payloadHash = hex(body)
  const headers = { host, 'x-amz-content-sha256': payloadHash, 'x-amz-date': amzDate }
  const signed = Object.keys(headers).join(';')
  const canonical = [
    method,
    path,
    '',
    ...Object.entries(headers).map(([k, v]) => `${k}:${v}`),
    '',
    signed,
    payloadHash,
  ].join('\n')
  const scope = `${day}/${region}/s3/aws4_request`
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, hex(canonical)].join('\n')
  const signingKey = hmac(
    hmac(hmac(hmac(`AWS4${config.secretAccessKey}`, day), region), 's3'),
    'aws4_request',
  )
  const signature = createHmac('sha256', signingKey).update(stringToSign).digest('hex')
  return {
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
    authorization: `AWS4-HMAC-SHA256 Credential=${config.accessKeyId}/${scope}, SignedHeaders=${signed}, Signature=${signature}`,
  }
}

/**
 * Path-style, SigV4-signed S3 client over `fetch` (no SDK dependency).
 * Credentials live only in the service process, never in a sandbox.
 */
export function createS3ObjectStore(config: S3Config): ObjectStore {
  const doFetch = config.fetch ?? fetch
  const base = new URL(config.endpoint)
  const prefix = base.pathname.replace(/\/+$/, '')

  function request(method: 'PUT' | 'GET', key: string, body = ''): Promise<Response> {
    const path = `${prefix}/${config.bucket}/${encodeKey(key)}`
    return doFetch(`${base.origin}${path}`, {
      method,
      headers: sign(config, base.host, { method, path, body }),
      ...(method === 'PUT' ? { body } : {}),
    })
  }

  return {
    async put(key, body) {
      const res = await request('PUT', key, body)
      if (!res.ok) throw new Error(`storage put ${key} failed: ${res.status}`)
    },
    async get(key) {
      const res = await request('GET', key)
      if (res.status === 404) return undefined
      if (!res.ok) throw new Error(`storage get ${key} failed: ${res.status}`)
      return res.text()
    },
  }
}
