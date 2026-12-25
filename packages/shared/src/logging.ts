import { pino, type DestinationStream, type Logger } from 'pino'

/** Paths redacted from every log line so secrets never reach the output. */
export const REDACT_PATHS: readonly string[] = [
  'slack.botToken',
  'slack.appToken',
  'slack.signingSecret',
  'telegram.botToken',
  'anthropic.apiKey',
  'openai.apiKey',
  'openrouter.apiKey',
  'github.app.privateKey',
  'github.token',
  'github.mountToken',
  'github.issueWriteToken',
  'mountToken',
  'issueWriteToken',
  'ANTHROPIC_GITHUB_READ_TOKEN',
  'GITHUB_ISSUES_WRITE_TOKEN',
  'app.privateKey',
  'privateKey',
  'GITHUB_APP_PRIVATE_KEY',
  'token',
  'botToken',
  'appToken',
  'signingSecret',
  'apiKey',
  'link.signingKey',
  'signingKey',
  'LINK_SIGNING_KEY',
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
            .replace(/(?:gh[oprsu]|github_pat)_[\w.-]+/g, '[redacted]')
            .replace(/(x-access-token:)[^@\s"\\]+/g, '$1[redacted]')
            .replace(/ftl1\.[\w.-]+/g, '[redacted]')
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
