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
