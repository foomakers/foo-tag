import { describe, it, expect } from 'vitest'
import type { CoalescedProgress } from '@learnn/collaboration'
import type { SandboxResult } from '@learnn/execution'
import { InMemoryObjectStore, type ObjectStore } from '@learnn/integrity'
import { objectStoreFromEnv, publishCompletedRun } from '../sandbox-result.js'
import { openTestDb, sqlitePorts } from '@learnn/storage-sqlite'

const result: SandboxResult = { jobId: 'job-34', status: 'completed', output: 'the report' }
const target = { channelId: 'C1', threadTs: '1.1' }

async function complete(store: ObjectStore) {
  const db = openTestDb()
  const messages: string[] = []
  const progress = {
    replace: async (text: string) => {
      messages.push(text)
    },
  } as unknown as CoalescedProgress
  await publishCompletedRun(sqlitePorts(db), store)(result, target, progress)
  const manifests = db.prepare('SELECT verified FROM manifests').all()
  const checkpoint = db.prepare("SELECT 1 FROM operations WHERE type='checkpoint_failed'").get()
  db.close()
  return { messages, manifests, checkpoint }
}

describe('completion gate: done only after a verified archive', () => {
  it('verified archive ⇒ done reported, manifest recorded', async () => {
    const store = new InMemoryObjectStore()
    const { messages, manifests } = await complete(store)
    expect(store.objects.has('job-34/manifest.json')).toBe(true)
    expect(manifests).toEqual([{ verified: 1 }])
    expect(messages.at(-1)).toContain('Run complete.')
  })

  it('storage down ⇒ never done, checkpoint_failed warning, nothing verified', async () => {
    const store: ObjectStore = {
      put: async () => {
        throw new Error('MinIO unreachable')
      },
      get: async () => undefined,
    }
    const { messages, manifests, checkpoint } = await complete(store)
    expect(messages.join('\n')).not.toContain('Run complete.')
    expect(messages.at(-1)).toMatch(/couldn't save.*checkpoint_failed/i)
    expect(manifests).toEqual([])
    expect(checkpoint).toBeDefined()
  })

  it('storage not configured ⇒ never done, checkpoint_failed recorded', async () => {
    const { messages, manifests, checkpoint } = await complete(objectStoreFromEnv({}))
    expect(messages.join('\n')).not.toContain('Run complete.')
    expect(manifests).toEqual([])
    expect(checkpoint).toBeDefined()
  })

  it('object store is configured only when fully set in the environment', async () => {
    await expect(objectStoreFromEnv({}).put('k', 'v')).rejects.toThrow('not configured')
    expect(
      objectStoreFromEnv({
        S3_ENDPOINT: 'http://127.0.0.1:9000',
        S3_BUCKET: 'b',
        S3_ACCESS_KEY_ID: 'a',
        S3_SECRET_ACCESS_KEY: 's',
      }),
    ).toBeDefined()
  })
})
