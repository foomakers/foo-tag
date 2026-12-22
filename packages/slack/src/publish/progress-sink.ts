import type { App } from '@slack/bolt'
import { plainText } from '@learnn/shared'
import { toBlocks } from '../publish.js'

interface ProgressTarget {
  readonly channelId: string
  readonly threadTs: string
}

interface WarnLogger {
  warn(obj: object, msg: string): void
}

const SECTION_MAX = 3000
const FALLBACK_MAX = 40000
const TRUNCATED = '…(earlier output truncated)\n'

/** Keep the latest output and terminal note without splitting an entity or code point. */
function fit(escaped: string, limit: number): string {
  if (escaped.length <= limit) return escaped
  let start = escaped.length - (limit - TRUNCATED.length)
  const entity = escaped.lastIndexOf('&', start - 1)
  if (entity >= 0) start = Math.max(start, escaped.indexOf(';', entity) + 1)
  if (escaped.codePointAt(start - 1)! > 0xffff) start++
  return TRUNCATED + escaped.slice(start)
}

function progressPayload(text: string) {
  // One extra unit distinguishes overflow from an exact fit before escaping.
  const escaped = plainText(text)
    .slice(-FALLBACK_MAX - 1)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
  return { text: fit(escaped, FALLBACK_MAX), blocks: toBlocks(fit(escaped, SECTION_MAX)) }
}

function isMessageNotFound(err: unknown): boolean {
  return (err as { data?: { error?: string } } | null)?.data?.error === 'message_not_found'
}

/**
 * Slack side of the coalesced progress message: `open` posts it once in the
 * thread and returns its `ts`; `update` edits that same message in place. Shapes
 * match collaboration's `ProgressSink` structurally — no Slack type crosses out.
 * An update to a deleted message is tolerated (logged, no crash).
 */
export class BoltProgressSink {
  constructor(
    private readonly app: Pick<App, 'client'>,
    private readonly logger?: WarnLogger,
  ) {}

  async open(target: ProgressTarget, text: string): Promise<string> {
    const res = await this.app.client.chat.postMessage({
      channel: target.channelId,
      thread_ts: target.threadTs,
      ...progressPayload(text),
    })
    if (res.ts === undefined) throw new Error('chat.postMessage returned no ts')
    return res.ts
  }

  async update(target: ProgressTarget, messageTs: string, text: string): Promise<void | false> {
    try {
      await this.app.client.chat.update({
        channel: target.channelId,
        ts: messageTs,
        ...progressPayload(text),
      })
    } catch (err) {
      if (!isMessageNotFound(err)) throw err
      this.logger?.warn({ messageTs }, 'progress message was deleted')
      return false
    }
  }
}
