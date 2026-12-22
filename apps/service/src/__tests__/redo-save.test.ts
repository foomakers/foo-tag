import { describe, it, expect } from 'vitest'
import { hasVerifiedManifest, InMemoryObjectStore } from '@learnn/integrity'
import type { JobState } from '@learnn/session'
import { lifecycleDeps } from '../lifecycle.js'
import { openDb, integrityStore, sqlitePorts } from '@learnn/storage-sqlite'

const job: JobState = {
  status: 'open',
  blocks: [],
  activeRunId: 'run-job-1',
  queuedInputs: [],
  jobId: 'job-1',
}
const broker = () => {
  throw new Error('unused')
}

describe('redo save of a stopped run (F7)', () => {
  it('archives the stopped run output, so the verified save exists with no completed publish', async () => {
    const db = openDb(':memory:')
    const provider = {
      result: async () => ({ jobId: 'job-1', status: 'stopped' as const, output: 'partial' }),
    }
    const deps = lifecycleDeps(
      sqlitePorts(db).integrity,
      broker,
      provider,
      new InMemoryObjectStore(),
    )
    expect(await hasVerifiedManifest(integrityStore(db), 'job-1')).toBe(false)
    expect(await deps.save(job)).toMatchObject({ verified: true })
    expect(await hasVerifiedManifest(integrityStore(db), 'job-1')).toBe(true)
  })

  it('is unverified when the archive write fails', async () => {
    const db = openDb(':memory:')
    const provider = {
      result: async () => ({ jobId: 'job-1', status: 'stopped' as const, output: 'x' }),
    }
    const store = {
      put: async () => {
        throw new Error('s3 down')
      },
      get: async () => '',
    }
    const deps = lifecycleDeps(sqlitePorts(db).integrity, broker, provider, store)
    expect(await deps.save(job)).toMatchObject({ verified: false })
  })
})
