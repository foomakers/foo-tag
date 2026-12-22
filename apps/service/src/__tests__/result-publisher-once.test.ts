import { describe, it, expect } from 'vitest'
import { openTestDb } from '@learnn/shared/test-utils'
import { BoltSlackResultPublisher } from '@learnn/slack'
import { renderFinalResult } from './render.js'
import { buildFinalResult } from './result-builder.js'
import { publishFinalResult, type PublishInput, type ResultSaver } from './publish-coordinator.js'
import { SqlitePublishLedger, runPublishLedgerMigration } from './publish-ledger.js'

/**
 * These witnesses drive the REAL {@link BoltSlackResultPublisher} (not the test
 * double) through a fake Slack web client, so the oracle counts final-result
 * messages posted by the production publisher path — the behaviour AC-1 owns.
 * The real publisher posts via `chat.postMessage`, then uploads via
 * `files.uploadV2`, and an upload failure propagates the RAW Slack error with no
 * `posted` property (r0-1). The coordinator's once-only ledger must still hold.
 */

const result = buildFinalResult({
  summary: 'Refined #29',
  toolsRead: ['read-file'],
  writes: [{ summary: 'Updated #29', issue: { title: 'Story', url: 'https://x/29' } }],
})

const finalText = renderFinalResult(result, [])

function baseInput(): PublishInput {
  return {
    runId: 'run-1',
    channelId: 'C1',
    threadTs: '1700000000.0001',
    result,
    files: [{ name: 'report.md', content: 'ok' }],
  }
}

function freshLedger(): SqlitePublishLedger {
  const db = openTestDb()
  runPublishLedgerMigration(db)
  return new SqlitePublishLedger(db)
}

const verifiedSaver: ResultSaver = { save: async () => ({ verified: true }) }

type App = ConstructorParameters<typeof BoltSlackResultPublisher>[0]

/**
 * A fake Slack web client. `chat.postMessage` records every successful post;
 * `files.uploadV2` throws a RAW error (no `posted` property) on its first call
 * when `failUpload`, modelling a `files.uploadV2` that fails AFTER the message
 * is already posted. `failFirstPost` makes the first `chat.postMessage` throw a
 * RAW error with NOTHING posted (atomic failure before any message).
 */
function fakeSlackApp(opts: { failUpload?: boolean; failFirstPost?: boolean }): {
  app: App
  posts: string[]
} {
  const posts: string[] = []
  let uploads = 0
  let postAttempts = 0
  const client = {
    chat: {
      postMessage: async (args: { text: string }) => {
        postAttempts += 1
        if (opts.failFirstPost && postAttempts === 1) throw new Error('slack 503 post')
        posts.push(args.text)
        return {}
      },
    },
    files: {
      uploadV2: async () => {
        uploads += 1
        if (opts.failUpload && uploads === 1) throw new Error('slack 503 upload')
        return {}
      },
    },
  }
  return { app: { client } as unknown as App, posts }
}

describe('publishFinalResult over the real BoltSlackResultPublisher — post-once (AC-1 / r0-1)', () => {
  it('posts exactly one final-result message when the real upload fails after the post and the run is retried', async () => {
    const { app, posts } = fakeSlackApp({ failUpload: true })
    const publisher = new BoltSlackResultPublisher(app)
    const ledger = freshLedger()
    const deps = { saver: verifiedSaver, publisher, ledger }

    // First delivery: chat.postMessage posts the final-result message, then
    // files.uploadV2 throws a RAW Slack error (no `posted` field).
    const first = await publishFinalResult(baseInput(), deps)
    // Re-delivery (AC-4 retries upload errors); the upload now succeeds.
    await publishFinalResult(baseInput(), deps)

    const finalResultPosts = posts.filter(text => text === finalText)

    expect(first.status).toBe('publish-failed')
    // ORACLE: final-result messages posted by the real publisher path.
    expect(finalResultPosts).toHaveLength(1)
  })

  it('re-posts the final-result message on retry when nothing was uploaded and the real upload simply succeeds', async () => {
    const { app, posts } = fakeSlackApp({ failUpload: false })
    const publisher = new BoltSlackResultPublisher(app)
    const ledger = freshLedger()
    const deps = { saver: verifiedSaver, publisher, ledger }

    const first = await publishFinalResult(baseInput(), deps)
    const second = await publishFinalResult(baseInput(), deps)

    const finalResultPosts = posts.filter(text => text === finalText)

    expect(first.status).toBe('published')
    expect(second.status).toBe('already-published')
    expect(finalResultPosts).toHaveLength(1)
  })

  it('re-posts on retry when the real post itself fails with nothing posted (no over-fix)', async () => {
    const { app, posts } = fakeSlackApp({ failFirstPost: true })
    const publisher = new BoltSlackResultPublisher(app)
    const ledger = freshLedger()
    const deps = { saver: verifiedSaver, publisher, ledger }

    // First delivery: chat.postMessage throws before anything is posted.
    const first = await publishFinalResult(baseInput(), deps)
    // Re-delivery: the ledger must be absent so the message is re-posted.
    const second = await publishFinalResult(baseInput(), deps)

    const finalResultPosts = posts.filter(text => text === finalText)

    expect(first.status).toBe('publish-failed')
    expect(second.status).toBe('published')
    expect(finalResultPosts).toHaveLength(1)
  })
})
