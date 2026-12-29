import { presentRecoveryBlocks } from '@learnn/collaboration'
import type { WriteConnector } from '@learnn/connectors'
import { reconcileUncertain } from '@learnn/execution'
import { operationsForRun, uncertainAfterRestart, uncertainRunIds } from '@learnn/integrity'
import { recoverOnStartup, type RecoveryResult } from '@learnn/session'
import { type CollaborationReads, type IntegrityStore, type Logger } from '@learnn/shared'

export const RECONCILE_INTERVAL_MS = 5 * 60_000

export interface OperationsBootDeps {
  integrity: IntegrityStore
  notices: Pick<CollaborationReads, 'uncertainRepositoryNotices'>
  connectorFor: (operationType: string) => WriteConnector | undefined
  /** Runs before each pass: the periodic one outlives the credentials found at boot. */
  refresh?: () => Promise<void>
  logger: Pick<Logger, 'info' | 'warn' | 'error'>
  /** Periodic trigger; defaults to an unref'd `setInterval`. */
  every?: (fn: () => void, ms: number) => void
}

const unrefInterval = (fn: () => void, ms: number): void => void setInterval(fn, ms).unref()

/**
 * Boot-time recovery of external writes (#32 `recoverOnStartup`) plus the reconcile trigger.
 * Writes left `in_flight` become `uncertain` and are reconciled (query-only) first; runs
 * still `uncertain` are blocked and reported, resolved by `agent op`. Reconcile then runs
 * periodically. Only runs with writes are loaded, so nothing is ever replayed blindly.
 */
export async function bootOperations(deps: OperationsBootDeps): Promise<RecoveryResult> {
  const { integrity, notices, connectorFor, refresh, logger, every = unrefInterval } = deps
  const reconcile = async (): Promise<void> => {
    await refresh?.()
    const { settled, remaining } = await reconcileUncertain(integrity, connectorFor)
    if (settled > 0)
      logger.info({ event: 'operations.reconciled', settled, remaining }, 'reconciled')
  }
  // Visibility only: an App refusal claimed but never confirmed may have been sent; never resend.
  const reportUncertainNotices = async (): Promise<void> => {
    try {
      const list = await notices.uncertainRepositoryNotices()
      if (list.available && list.value.length > 0)
        logger.warn(
          { event: 'repository_notice.uncertain', notices: list.value },
          'App refusals with unconfirmed delivery, not resent',
        )
    } catch (err) {
      logger.error({ event: 'repository_notice.read_failed', err }, 'uncertain notices unreadable')
    }
  }
  await reportUncertainNotices()
  return recoverOnStartup({
    restoreProcesses: async () => {
      // Provider processes do not survive a restart: their unsettled writes may have landed.
      await uncertainAfterRestart(integrity)
      await reconcile()
    },
    loadRuns: async () =>
      (await uncertainRunIds(integrity)).map(runId => ({ runId, jobId: runId, inputIds: [] })),
    operationsForRun: runId => operationsForRun(integrity, runId),
    // The uncertain rows are the persisted block; `agent op` resolves them.
    persistBlock: () => undefined,
    preserveInputs: () => undefined,
    startRun: async () => undefined,
    notifyBlocks: blocks =>
      logger.warn(
        { event: 'recovery.blocked', runs: blocks.length },
        presentRecoveryBlocks(blocks),
      ),
    startScheduler: () =>
      every(() => {
        reconcile().catch((err: unknown) =>
          logger.error({ event: 'operations.reconcile_failed', err }, 'reconcile pass failed'),
        )
      }, RECONCILE_INTERVAL_MS),
  })
}
