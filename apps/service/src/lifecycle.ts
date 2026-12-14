import {
  CLOSE_ACTION,
  CLOSE_CANCEL,
  CLOSE_CONFIRM,
  isCommandAuthorized,
  presentCloseCancelled,
  presentClosePrompt,
  type Question,
} from '@learnn/collaboration'
import { runIntegrityMigrations, saveRun } from '@learnn/integrity'
import { archiveThread, type LifecycleDeps, type QuestionBroker } from '@learnn/session'
import type { Db } from '@learnn/shared'

type Jobs = Parameters<typeof archiveThread>[0]['jobs']

const verifiedSave =
  (db: Db): LifecycleDeps['save'] =>
  async job =>
    saveRun(db, { runId: job.jobId ?? 'thread', output: '', workspace: [] })

/** Verified save for `redo`/`close`, and the `close` confirmation button (a bound, expiring question). */
export function lifecycleDeps(db: Db, broker: () => QuestionBroker): LifecycleDeps {
  runIntegrityMigrations(db)
  return {
    save: verifiedSave(db),
    confirmClose: async input => {
      await broker().raise({
        ...input,
        action: CLOSE_ACTION,
        prompt: presentClosePrompt(),
        options: [CLOSE_CONFIRM, CLOSE_CANCEL],
      })
    },
  }
}

/**
 * Click side of the `close` button: the permission is rechecked by Slack user id
 * at click time, and the archive follows a verified save only.
 */
export function closeClick(o: {
  db: Db
  jobs: Jobs
  commandAllowlist: readonly string[]
  publish: (q: Question, text: string) => Promise<void>
}) {
  return {
    permit: (q: Question, actorId: string): boolean =>
      q.action !== CLOSE_ACTION || isCommandAuthorized(actorId, o.commandAllowlist),
    handBack: async (q: Question): Promise<void> => {
      if (q.chosenOption === CLOSE_CONFIRM) {
        await archiveThread(
          {
            jobs: o.jobs,
            save: verifiedSave(o.db),
            publish: text => o.publish(q, text),
          },
          q.threadTs,
        )
      } else await o.publish(q, presentCloseCancelled())
    },
  }
}
