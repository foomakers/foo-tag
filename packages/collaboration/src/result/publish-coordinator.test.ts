import { describe, it, expect } from 'vitest'
import { checkOutFiles, type OutFile } from '@learnn/execution'
import { saveRun } from '@learnn/integrity'
import type { ResultMessage, SlackResultPublisher } from '@learnn/slack'
import { FakeResultPublisher } from '../test-utils/fake-slack-publisher.js'
import { renderFinalResult } from './render.js'
import { buildFinalResult } from './result-builder.js'
import { publishFinalResult, type PublishInput, type ResultSaver } from './publish-coordinator.js'
import { SqlitePublishLedger, runPublishLedgerMigration } from './publish-ledger.js'
import { openTestDb, runIntegrityMigrations, integrityStore } from '@learnn/storage-sqlite'

const result = buildFinalResult({
  summary: 'Refined #29',
  toolsRead: ['read-file'],
  writes: [{ summary: 'Updated #29', issue: { title: 'Story', url: 'https://x/29' } }],
})

function baseInput(overrides: Partial<PublishInput> = {}): PublishInput {
  return {
    runId: 'run-1',
    channelId: 'C1',
    threadTs: '1700000000.0001',
    result,
    files: [],
    ...overrides,
  }
}

function freshLedger(): SqlitePublishLedger {
  const db = openTestDb()
  runPublishLedgerMigration(db)
  return new SqlitePublishLedger(db)
}

const verifiedSaver: ResultSaver = { save: async () => ({ verified: true }) }

describe('publishFinalResult — post-once (AC-1)', () => {
  it('posts exactly one message; re-delivery of the same run collapses to one', async () => {
    const publisher = new FakeResultPublisher()
    const ledger = freshLedger()
    const deps = { saver: verifiedSaver, publisher, ledger }

    const first = await publishFinalResult(baseInput(), deps)
    const second = await publishFinalResult(baseInput(), deps)

    expect(first).toEqual({ status: 'published' })
    expect(second).toEqual({ status: 'already-published' })
    expect(publisher.published).toHaveLength(1)
  })
})

describe('publishFinalResult — secret-withhold (AC-2)', () => {
  it('attaches only passing files; a secret-bearing file is never published', async () => {
    const outFiles: OutFile[] = [
      { name: 'report.md', content: 'all good' },
      { name: 'leak.txt', content: 'api_key="AKIAIOSFODNN7EXAMPLE"' },
    ]
    const { passed, skipped } = checkOutFiles(outFiles, {
      allowedExtensions: ['md', 'txt'],
      maxBytes: 1024,
    })
    expect(skipped).toEqual([{ name: 'leak.txt', reason: 'secret-detected' }])

    const publisher = new FakeResultPublisher()
    const withheld = skipped.map(s => ({ name: s.name, reason: s.reason }))
    await publishFinalResult(baseInput({ files: passed, withheld }), {
      saver: verifiedSaver,
      publisher,
      ledger: freshLedger(),
    })

    const names = publisher.published[0]?.files.map(f => f.name)
    expect(names).toEqual(['report.md'])
    // the withhold reason is surfaced in the thread, the secret never is
    expect(publisher.published[0]?.text).toContain('leak.txt — secret-detected')
    expect(publisher.published[0]?.text).not.toContain('AKIA')
  })
})

describe('publishFinalResult — save verified before post (AC-3)', () => {
  it('saves and verifies (real integrity manifest) before the message is posted', async () => {
    const db = openTestDb()
    runIntegrityMigrations(db)
    const order: string[] = []
    const saver: ResultSaver = {
      save: async () => {
        const outcome = await saveRun(integrityStore(db), {
          runId: 'run-1',
          output: 'the answer',
          workspace: [{ name: 'out/a.txt', content: 'alpha' }],
        })
        order.push('save')
        return outcome.verified ? { verified: true } : { verified: false, reason: 'x' }
      },
    }
    const published: ResultMessage[] = []
    const publisher: SlackResultPublisher = {
      publishResult: async (message: ResultMessage) => {
        order.push('publish')
        published.push(message)
      },
    }

    const outcome = await publishFinalResult(baseInput(), {
      saver,
      publisher,
      ledger: freshLedger(),
    })

    expect(outcome).toEqual({ status: 'published' })
    expect(order).toEqual(['save', 'publish'])
    const manifest = db.prepare(`SELECT verified FROM manifests WHERE run_id = ?`).get('run-1') as {
      verified: number
    }
    expect(manifest.verified).toBe(1)
    db.close()
  })
})

describe('publishFinalResult — failure injection (AC-4)', () => {
  it('a failed save claims no "done", surfaces the failure, and is not marked published', async () => {
    const publisher = new FakeResultPublisher()
    const ledger = freshLedger()
    const failingSaver: ResultSaver = {
      save: async () => ({ verified: false, reason: 'disk full' }),
    }

    const outcome = await publishFinalResult(baseInput(), {
      saver: failingSaver,
      publisher,
      ledger,
    })

    expect(outcome).toEqual({ status: 'save-failed', reason: 'disk full' })
    expect(publisher.published).toHaveLength(1)
    expect(publisher.published[0]?.text).toContain('disk full')
    expect(publisher.published[0]?.files).toEqual([])
    expect(ledger.has('run-1')).toBe(false)
  })

  it('a failed upload claims no "done" and is not marked published', async () => {
    const publisher = new FakeResultPublisher()
    publisher.failNextUpload('slack 503')
    const ledger = freshLedger()

    const outcome = await publishFinalResult(baseInput(), {
      saver: verifiedSaver,
      publisher,
      ledger,
    })

    expect(outcome).toEqual({ status: 'publish-failed', reason: 'slack 503' })
    expect(publisher.published[0]?.text).toContain('slack 503')
    expect(ledger.has('run-1')).toBe(false)
  })
})

describe('publishFinalResult — upload fails after the message is posted (AC-1 / r0-1)', () => {
  it('posts exactly one final-result message when the upload fails after the post and the run is retried', async () => {
    const publisher = new FakeResultPublisher()
    const ledger = freshLedger()
    const deps = { saver: verifiedSaver, publisher, ledger }
    const input = baseInput({ files: [{ name: 'report.md', content: 'ok' }] })

    // First delivery: the real publisher posts the message, then the upload
    // throws (Slack 503). The message is already in the thread.
    publisher.failNextUploadAfterPost('slack 503')
    const first = await publishFinalResult(input, deps)
    // Re-delivery (AC-4 retries upload errors); the upload now succeeds.
    await publishFinalResult(input, deps)

    const finalText = renderFinalResult(result, [])
    const finalResultMessages = publisher.published.filter(m => m.text === finalText)

    expect(first.status).toBe('publish-failed')
    // ORACLE: exactly one final-result message in the thread after the retry (AC-1).
    expect(finalResultMessages).toHaveLength(1)
  })
})
