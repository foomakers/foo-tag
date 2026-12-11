import { expect, it, vi } from 'vitest'
import { RunTracker } from '@learnn/execution'
import { openTestDb } from '@learnn/shared/test-utils'
import { Admission } from '../admission.js'
import { recordingLogger } from '../test-utils/recording-logger.js'

it.each(['throw', 'reject'])(
  'logs a queued start failure (%s) and drains the next job',
  async mode => {
    const db = openTestDb()
    const logger = recordingLogger().logger
    const logged = vi.spyOn(logger, 'error')
    const tracker = new RunTracker()
    const failure = new Error('thread notification failed')
    const first = Promise.withResolvers<void>()
    const started: string[] = []
    const admission = new Admission({
      db,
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
      const running = submit('first')
      if (running.kind !== 'started') throw new Error('expected immediate start')
      expect(submit('failed').kind).toBe('queued')
      expect(submit('last').kind).toBe('queued')
      first.resolve()
      await running.done
      await new Promise(resolve => setImmediate(resolve))
      expect(logged).toHaveBeenCalledWith(
        expect.objectContaining({ jobRef: 'failed', err: failure }),
        expect.any(String),
      )
      expect(started).toEqual(['first', 'failed', 'last'])
      expect(tracker.counts().skill).toBe(0)
    } finally {
      db.close()
    }
  },
)
