import {
  CLOSE_ACTION,
  CLOSE_CANCEL,
  CLOSE_CONFIRM,
  isCommandAuthorized,
  presentCloseCancelled,
  presentClosePrompt,
  presentSaveFailed,
  type Question,
} from '@learnn/collaboration'
import type { SandboxProvider } from '@learnn/execution'
import { archiveRun, hasVerifiedManifest, type ObjectStore } from '@learnn/integrity'
import { archiveThread, jobKey, type LifecycleDeps, type QuestionBroker } from '@learnn/session'
import type { IntegrityStore } from '@learnn/shared'
import { objectStoreFromEnv } from './sandbox-result.js'

type Jobs = Parameters<typeof archiveThread>[0]['jobs']

/** The job's real output was archived and read back when its run completed; no such manifest, no save. */
const verifiedSave =
  (
    integrity: IntegrityStore,
  ): ((job: Parameters<LifecycleDeps['save']>[0]) => ReturnType<LifecycleDeps['save']>) =>
  async job =>
    job.jobId !== undefined && (await hasVerifiedManifest(integrity, job.jobId))
      ? { verified: true }
      : { verified: false, reason: 'no verified save of the job output' }

/** A job's output is read from the provider of its own channel. */
type ChannelResults = {
  result: (jobId: string, channelId: string) => ReturnType<SandboxProvider['result']>
}

/** A stopped run never publishes a completed result: archive what it produced before the save. */
export const archivingSave =
  (
    integrity: IntegrityStore,
    provider: ChannelResults,
    store: ObjectStore,
  ): LifecycleDeps['save'] =>
  async (job, channelId) => {
    const saved = await verifiedSave(integrity)(job)
    if (saved.verified || job.jobId === undefined) return saved
    const { output } = await provider.result(job.jobId, channelId)
    return archiveRun(integrity, { runId: job.jobId, output, workspace: [] }, { store })
  }

/** Verified save for `redo`/`close`, and the `close` confirmation button (a bound, expiring question). */
export function lifecycleDeps(
  integrity: IntegrityStore,
  broker: () => QuestionBroker,
  provider: ChannelResults,
  store: ObjectStore = objectStoreFromEnv(),
): LifecycleDeps {
  return {
    save: archivingSave(integrity, provider, store),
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
  jobs: Jobs
  save: LifecycleDeps['save']
  commandAllowlist: readonly string[]
  publish: (q: Question, text: string) => Promise<void>
  /** Ends the sandbox that waits for the thread's next run; false when none waits. */
  endSandbox?: (q: Question) => Promise<boolean>
  onError: (error: unknown) => void
}) {
  return {
    permit: (q: Question, actorId: string): boolean =>
      q.action !== CLOSE_ACTION || isCommandAuthorized(actorId, o.commandAllowlist),
    handBack: async (q: Question): Promise<void> => {
      try {
        if (q.chosenOption === CLOSE_CONFIRM) {
          await archiveThread(
            {
              jobs: o.jobs,
              save: job => o.save(job, q.channelId),
              publish: text => o.publish(q, text),
              endSandbox: async () => (await o.endSandbox?.(q)) ?? false,
            },
            jobKey(q),
          )
        } else await o.publish(q, presentCloseCancelled())
      } catch (error) {
        o.onError(error)
        const reason = error instanceof Error ? error.message : String(error)
        await o.publish(q, presentSaveFailed('close', reason)).catch(o.onError)
      }
    },
  }
}
