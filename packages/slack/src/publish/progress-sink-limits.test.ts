import { describe, it, expect } from 'vitest'
import type { App } from '@slack/bolt'
import { BoltProgressSink } from './progress-sink.js'

const SECTION_MAX = 3000

type Blocks = Array<{ text: { text: string } }> | undefined

function slackError(code: string): Error {
  return Object.assign(new Error(`An API error occurred: ${code}`), { data: { error: code } })
}

function strict(a: Record<string, unknown>): void {
  for (const b of (a.blocks as Blocks) ?? []) {
    if (b.text.text.length > SECTION_MAX) throw slackError('invalid_blocks')
  }
}

function fakeApp(updateError?: Error): {
  app: App
  posts: Array<Record<string, unknown>>
  updates: Array<Record<string, unknown>>
} {
  const posts: Array<Record<string, unknown>> = []
  const updates: Array<Record<string, unknown>> = []
  const client = {
    chat: {
      postMessage: async (a: Record<string, unknown>) => {
        strict(a)
        posts.push(a)
        return { ts: '1700000001.000200' }
      },
      update: async (a: Record<string, unknown>) => {
        if (updateError) throw updateError
        strict(a)
        updates.push(a)
        return {}
      },
    },
  }
  return { app: { client } as unknown as App, posts, updates }
}

const target = { channelId: 'C1', threadTs: '1700000000.000100' }
const sectionText = (a: Record<string, unknown> | undefined): string =>
  ((a?.blocks as Blocks) ?? []).map(b => b.text.text).join('')

describe('BoltProgressSink respects the Slack section limit (r0-4)', () => {
  it('W-r0-4a: open with a 5000-char first chunk posts within limits instead of throwing', async () => {
    const { app, posts } = fakeApp()
    await expect(new BoltProgressSink(app).open(target, 'x'.repeat(5000))).resolves.toBe(
      '1700000001.000200',
    )
    expect(sectionText(posts[0]).length).toBeLessThanOrEqual(SECTION_MAX)
  })

  it('W-r0-4b: update with a 5000-char body delivers the terminal note within limits', async () => {
    const { app, updates } = fakeApp()
    const text = `${'x'.repeat(5000)}\n\nerror: boom-terminal`
    await new BoltProgressSink(app).update(target, 'ts', text)
    expect(updates).toHaveLength(1)
    const rendered = sectionText(updates[0])
    expect(rendered.length).toBeLessThanOrEqual(SECTION_MAX)
    expect(rendered).toContain('error: boom-terminal')
  })

  it('W-r0-4c: update errors other than message_not_found are not silently dropped', async () => {
    const { app } = fakeApp(slackError('invalid_blocks'))
    const warnings: string[] = []
    const sink = new BoltProgressSink(app, { warn: (_o, m) => void warnings.push(m) })
    await expect(sink.update(target, 'ts', 'short')).rejects.toThrow(/invalid_blocks/)
  })

  it('C-r0-4d: text within limits is rendered unchanged (control)', async () => {
    const { app, updates } = fakeApp()
    await new BoltProgressSink(app).update(target, 'ts', 'y'.repeat(2999))
    expect(sectionText(updates[0])).toBe('y'.repeat(2999))
  })

  it('C-r0-4e: message_not_found stays tolerated and logged (control)', async () => {
    const { app } = fakeApp(slackError('message_not_found'))
    const warnings: string[] = []
    const sink = new BoltProgressSink(app, { warn: (_o, m) => void warnings.push(m) })
    await expect(sink.update(target, 'gone', 'x')).resolves.toBeUndefined()
    expect(warnings).toHaveLength(1)
  })
})
