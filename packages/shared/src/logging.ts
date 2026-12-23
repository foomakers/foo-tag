import { pino, type DestinationStream, type Logger } from 'pino'

/** Paths redacted from every log line so secrets never reach the output. */
export const REDACT_PATHS: readonly string[] = [
  'slack.botToken',
  'slack.appToken',
  'slack.signingSecret',
  'telegram.botToken',
  'anthropic.apiKey',
  'github.app.privateKey',
  'app.privateKey',
  'privateKey',
  'GITHUB_APP_PRIVATE_KEY',
  'token',
  'botToken',
  'appToken',
  'signingSecret',
  'apiKey',
]

export function createLogger(
  level: string = process.env['LOG_LEVEL'] ?? 'info',
  destination?: DestinationStream,
): Logger {
  return pino(
    {
      level,
      redact: { paths: [...REDACT_PATHS], censor: '[redacted]' },
      hooks: {
        // Also cover interpolated messages, serialized errors and nested records.
        streamWrite: line =>
          line
            .replace(/ghs_[\w.-]+/g, '[redacted]')
            .replace(
              /-----BEGIN (?:RSA )?PRIVATE KEY-----[^"]*?-----END (?:RSA )?PRIVATE KEY-----/g,
              '[redacted]',
            ),
      },
    },
    destination,
  )
}

export type { Logger }
