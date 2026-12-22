import { pino, type Logger } from 'pino'

/** Paths redacted from every log line so secrets never reach the output. */
export const REDACT_PATHS: readonly string[] = [
  'slack.botToken',
  'slack.appToken',
  'slack.signingSecret',
  'telegram.botToken',
  'anthropic.apiKey',
  'botToken',
  'appToken',
  'signingSecret',
  'apiKey',
]

export function createLogger(level: string = process.env['LOG_LEVEL'] ?? 'info'): Logger {
  return pino({
    level,
    redact: { paths: [...REDACT_PATHS], censor: '[redacted]' },
  })
}

export type { Logger }
