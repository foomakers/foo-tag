import type { App } from '@slack/bolt'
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

/** Keep the tail (latest output + terminal note) within one Block Kit section. */
function fit(text: string, limit: number): string {
  if (text.length <= limit) return text
  return TRUNCATED + text.slice(text.length - (limit - TRUNCATED.length))
}

function isMessageNotFound(err: unknown): boolean {
  const e = err as { data?: { error?: string }; message?: string }
  return e?.data?.error === 'message_not_found' || /message_not_found/.test(e?.message ?? '')
}

/**
 * Slack side of the coalesced progress message: `open` posts it once in the
 * thread and returns its `ts`; `update` edits that same message in place. Shapes
 * match collaboration's `ProgressSink` structurally — no Slack type crosses out.
 * An update to a deleted message is tolerated (logged, no crash).
 */
export class BoltProgressSink {
  constructor(
    private readonly app: App,
    private readonly logger?: WarnLogger,
  ) {}

  async open(target: ProgressTarget, text: string): Promise<string> {
    const res = await this.app.client.chat.postMessage({
      channel: target.channelId,
      thread_ts: target.threadTs,
      text: fit(text, FALLBACK_MAX),
      blocks: toBlocks(fit(text, SECTION_MAX)),
    })
    if (res.ts === undefined) throw new Error('chat.postMessage returned no ts')
    return res.ts
  }

  async update(
    target: ProgressTarget,
    messageTs: string,
    text: string,
    onDeleted?: () => void,
  ): Promise<void> {
    try {
      await this.app.client.chat.update({
        channel: target.channelId,
        ts: messageTs,
        text: fit(text, FALLBACK_MAX),
        blocks: toBlocks(fit(text, SECTION_MAX)),
      })
    } catch (err) {
      if (!isMessageNotFound(err)) throw err
      this.logger?.warn({ err, messageTs }, 'progress update failed')
      onDeleted?.()
    }
  }
}
