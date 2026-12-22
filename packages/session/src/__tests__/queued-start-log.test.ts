import { expect, it } from 'vitest'
import { RunTracker } from '@learnn/execution'
import { Admission } from '../admission.js'
import { recordingLogger } from '../test-utils/recording-logger.js'
import { openTestDb, sessionStore } from '@learnn/storage-sqlite'

it.each(['throw', 'reject'])(
  'logs a queued start failure (%s) and drains the next job',
  async mode => {
    const db = openTestDb()
    const { logger, errors } = recordingLogger()
    const tracker = new RunTracker()
    const failure = new Error('thread notification failed')
    const first = Promise.withResolvers<void>()
    const started: string[] = []
    const admission = new Admission({
      store: sessionStore(db),
      tracker,
      logger,
      cap: 1,
      limits: { minDiskBytes: 1, minMemoryBytes: 1 },
      resources: () => ({ freeDiskBytes: 2, freeMemoryBytes: 2 }),
      start: job => {
        started.push(job.ref)
        if (job.ref === 'first') return first.promise
        if (job.ref === 'last') return Promise.resolve()
        if (mode === 'throw') throw failure
        return Promise.reject(failure)
      },
    })
    try {
      const submit = (ref: string) => admission.submit({ ref, kind: 'skill', payload: {} })
      const running = await submit('first')
      if (running.kind !== 'started') throw new Error('expected immediate start')
      expect((await submit('failed')).kind).toBe('queued')
      expect((await submit('last')).kind).toBe('queued')
      first.resolve()
      await running.done
      await new Promise(resolve => setImmediate(resolve))
      expect(errors).toMatchObject([
        { obj: { jobRef: 'failed', err: failure }, msg: expect.any(String) },
      ])
      expect(started).toEqual(['first', 'failed', 'last'])
      expect(tracker.counts().skill).toBe(0)
    } finally {
      db.close()
    }
  },
)
