import {
  assertWriteOperation,
  classifyWriteError,
  invalidInput,
  isNonEmptyString,
  type WriteConnector,
} from './write.js'

export const SLACK_WRITE_OPERATIONS = ['slack.post'] as const

/** Low-level Slack port; `marker` rides in message metadata so a post can be looked up later. */
export interface SlackPostApi {
  /** Returns the message `ts`. */
  postMessage(
    channel: string,
    text: string,
    opts: { threadTs?: string | undefined; marker?: string | undefined },
  ): Promise<string>
  /** Looks a message up by marker; throws when the lookup itself fails. */
  findByMarker(channel: string, marker: string, threadTs?: string): Promise<string | undefined>
  exists(channel: string, ts: string): Promise<boolean>
}

interface SlackInput {
  channel: string
  text: string
  threadTs?: string
}

function parseInput(input: unknown): SlackInput {
  const { channel, text, threadTs } = (input ?? {}) as Record<string, unknown>
  if (!isNonEmptyString(channel) || !isNonEmptyString(text))
    throw invalidInput('slack.post needs channel and text')
  if (threadTs !== undefined && typeof threadTs !== 'string')
    throw invalidInput('threadTs must be a string')
  return { channel, text, ...(threadTs ? { threadTs } : {}) }
}

const refOf = (channel: string, ts: string) => `${channel}:${ts}`

/**
 * Slack post is key-less: the marker is only a best-effort lookup handle. A message found
 * is proof it landed; an absent one is NOT proof it did not (history lags), so it stays
 * `unresolved` and the operator decides via `link`.
 */
export class SlackPostConnector implements WriteConnector {
  readonly operations: readonly string[] = SLACK_WRITE_OPERATIONS
  readonly keyless = true

  constructor(private readonly api: SlackPostApi) {}

  async execute({ op, input, idempotencyKey }: Parameters<WriteConnector['execute']>[0]) {
    assertWriteOperation(this, op)
    const { channel, text, threadTs } = parseInput(input)
    if (idempotencyKey) {
      const landed = await this.api.findByMarker(channel, idempotencyKey, threadTs)
      if (landed) return { externalRef: refOf(channel, landed) }
    }
    const ts = await this.api.postMessage(channel, text, { threadTs, marker: idempotencyKey })
    return { externalRef: refOf(channel, ts) }
  }

  classifyError = classifyWriteError

  async reconcile({ op, input, idempotencyKey }: Parameters<WriteConnector['reconcile']>[0]) {
    assertWriteOperation(this, op)
    if (!idempotencyKey) return { outcome: 'unresolved' as const }
    const { channel, threadTs } = parseInput(input)
    try {
      const ts = await this.api.findByMarker(channel, idempotencyKey, threadTs)
      return ts
        ? { outcome: 'succeeded' as const, externalRef: refOf(channel, ts) }
        : { outcome: 'unresolved' as const }
    } catch {
      return { outcome: 'unresolved' as const }
    }
  }

  async verifyRef(op: string, ref: string) {
    assertWriteOperation(this, op)
    const i = ref.indexOf(':')
    return i > 0 ? this.api.exists(ref.slice(0, i), ref.slice(i + 1)).catch(() => false) : false
  }
}
