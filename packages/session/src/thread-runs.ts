import type { Logger, ThreadRun, ThreadRunStore } from '@learnn/shared'

export type ThreadRunWrites = Pick<ThreadRunStore, 'putThreadRun' | 'endThreadRun'>

/**
 * Thread run records, written one at a time in call order. Best effort: a failed write is
 * logged and the returned promise never rejects.
 */
export function threadRunRecorder(runs: ThreadRunWrites, logger?: Logger) {
  let tail = Promise.resolve()
  const write = (run: () => Promise<void>): Promise<void> =>
    (tail = tail.then(run).catch((err: unknown) => {
      logger?.warn({ err }, 'thread run record failed')
    }))
  return {
    put: ({ id, teamId, channelId, threadTs, state }: Omit<ThreadRun, 'at'>) => {
      const run = { id, teamId, channelId, threadTs, state, at: new Date().toISOString() }
      return write(() => runs.putThreadRun(run))
    },
    end: (id: string) => write(() => runs.endThreadRun(id)),
  }
}
