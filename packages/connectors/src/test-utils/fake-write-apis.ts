import type { GitHubWriteApi } from '../github-write.js'
import type { SlackPostApi } from '../slack-post.js'

/** How the fake's write call ends: lands normally, lands then loses the response, or never lands. */
export type FakeWriteBehavior = 'ok' | 'landed-then-timeout' | 'timeout' | 'reject-422'

function outcome(behavior: FakeWriteBehavior, land: () => string): string {
  if (behavior === 'reject-422') throw Object.assign(new Error('unprocessable'), { status: 422 })
  if (behavior === 'timeout') throw new Error('timeout')
  const ref = land()
  if (behavior === 'landed-then-timeout') throw new Error('timeout')
  return ref
}

export class FakeGitHubWriteApi implements GitHubWriteApi {
  /** Every artifact that actually landed, with the body that carried the marker. */
  readonly landed: Array<{ url: string; body: string }> = []
  behavior: FakeWriteBehavior = 'ok'
  lookupUnavailable = false

  private land(body: string, kind: string) {
    const url = `https://github.com/o/r/${kind}/${this.landed.length + 1}`
    this.landed.push({ url, body })
    return url
  }
  async createIssue(_repo: string, _title: string, body: string) {
    return outcome(this.behavior, () => this.land(body, 'issues'))
  }
  async commentIssue(_repo: string, number: number, body: string) {
    return outcome(this.behavior, () => this.land(body, `issues/${number}#c`))
  }
  async findByMarker(_repo: string, marker: string) {
    if (this.lookupUnavailable) throw new Error('lookup unavailable')
    return this.landed.find(a => a.body.includes(marker))?.url
  }
  async exists(_repo: string, url: string) {
    return this.landed.some(a => a.url === url)
  }
}

export class FakeSlackPostApi implements SlackPostApi {
  readonly landed: Array<{ ts: string; channel: string; marker?: string | undefined }> = []
  behavior: FakeWriteBehavior = 'ok'
  lookupUnavailable = false

  async postMessage(channel: string, _text: string, opts: { marker?: string | undefined }) {
    return outcome(this.behavior, () => {
      const ts = `${this.landed.length + 1}.000`
      this.landed.push({ ts, channel, marker: opts.marker })
      return ts
    })
  }
  async findByMarker(channel: string, marker: string) {
    if (this.lookupUnavailable) throw new Error('lookup unavailable')
    return this.landed.find(m => m.channel === channel && m.marker === marker)?.ts
  }
  async exists(channel: string, ts: string) {
    return this.landed.some(m => m.channel === channel && m.ts === ts)
  }
}
