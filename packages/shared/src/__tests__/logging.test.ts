import { describe, it, expect } from 'vitest'
import { pino } from 'pino'
import { REDACT_PATHS, createLogger } from '../logging.js'

describe('createLogger', () => {
  it('redacts secret paths from the output', () => {
    const lines: string[] = []
    const logger = pino(
      { redact: { paths: [...REDACT_PATHS], censor: '[redacted]' } },
      { write: (s: string) => lines.push(s) },
    )
    logger.info({ apiKey: 'sk-secret', note: 'ok' }, 'msg')
    const out = lines.join('')
    expect(out).toContain('[redacted]')
    expect(out).not.toContain('sk-secret')
    expect(out).toContain('ok')
  })

  it('builds a logger at the requested level', () => {
    expect(createLogger('debug').level).toBe('debug')
  })
})

it('redacts App keys and installation tokens in log records and messages', () => {
  const lines: string[] = []
  const logger = createLogger('info', { write: (line: string) => lines.push(line) })
  const token = 'ghs_' + 'a'.repeat(36) + '.payload.signature'
  logger.info(
    {
      github: {
        app: { privateKey: 'pem-secret' },
        token: 'read-secret',
        mountToken: 'mount-secret',
        issueWriteToken: 'write-secret',
      },
      GITHUB_APP_PRIVATE_KEY: 'raw-secret',
      token,
    },
    'failed %s',
    token,
  )
  const out = lines.join('')
  expect(out).toContain('failed')
  expect(out).not.toContain('secret')
  expect(out).not.toContain('payload')
  expect(out).not.toContain('ghs_')
})

it.each(['ghp_', 'gho_', 'ghu_', 'ghr_', 'github_pat_'])(
  'redacts a legacy %s token, alone or in a clone URL (#161)',
  prefix => {
    const lines: string[] = []
    const logger = createLogger('info', { write: (line: string) => lines.push(line) })
    const token = prefix + 'a1_B'.repeat(9)
    const url = `https://x-access-token:${token}@github.com/org/web.git`
    logger.info({ err: new Error(`clone ${url} failed`), nested: { url } }, 'failed %s', token)
    const out = lines.join('')
    expect(out).toContain('failed')
    expect(out).not.toContain(prefix)
    expect(out).not.toContain('a1_B')
  },
)

it('redacts the credentials of a clone URL whatever the token looks like (#161)', () => {
  const lines: string[] = []
  const logger = createLogger('info', { write: (line: string) => lines.push(line) })
  logger.info({ url: 'https://x-access-token:opaque%2Bvalue@github.com/org/web.git' }, 'cloning')
  const out = lines.join('')
  expect(out).toContain('github.com/org/web.git')
  expect(out).not.toContain('opaque')
})

it('redacts a cut clone URL and keeps the record valid JSON (#161)', () => {
  const lines: string[] = []
  const logger = createLogger('info', { write: (line: string) => lines.push(line) })
  logger.info({ quoted: '"https://x-access-token:opaque"', cut: 'x-access-token:opaque\nnext' })
  expect(JSON.parse(lines.join(''))).toMatchObject({
    quoted: '"https://x-access-token:[redacted]"',
    cut: 'x-access-token:[redacted]\nnext',
  })
})

it('redacts repeated credential prefixes in linear time (#161)', () => {
  const logger = createLogger('info', { write: () => undefined })
  const start = performance.now()
  logger.info('x-access-token:'.repeat(32_000))
  expect(performance.now() - start).toBeLessThan(1_000)
})

it.each(['anthropic', 'openai', 'openrouter'])(
  'redacts the %s key of a logged config',
  provider => {
    const lines: string[] = []
    const logger = createLogger('info', { write: (line: string) => lines.push(line) })
    logger.info({ [provider]: { apiKey: 'sk-secret' } }, 'config')
    expect(lines.join('')).toContain('config')
    expect(lines.join('')).not.toContain('sk-secret')
  },
)

describe('chat identity link redaction (#155)', () => {
  it('never logs the signing key or a link token', () => {
    const lines: string[] = []
    const logger = createLogger('info', { write: line => void lines.push(line) })
    const token = 'ftl1.eyJhIjoxfQ-_.c2ln-_x'
    logger.info({ link: { signingKey: 'KEY-1' }, signingKey: 'KEY-1', LINK_SIGNING_KEY: 'KEY-1' })
    logger.error(new Error(`failed for https://console.example/link#${token}`))
    logger.info(`sent ${token}`)
    const out = lines.join('')
    expect(out).toContain('failed for')
    expect(out).not.toMatch(/KEY-1|eyJhIjoxfQ|c2ln/)
  })
})
