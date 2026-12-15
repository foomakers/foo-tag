export const packageName = '@learnn/integrity'
export { INTEGRITY_MIGRATIONS, runIntegrityMigrations } from './save/schema.js'
export {
  recordOperation,
  recordPlanned,
  markInFlight,
  settle,
  transitionOperation,
  getOperation,
  appendAudit,
  listAudit,
  type Operation,
  type OperationRow,
  type OperationState,
  type OperationStatus,
  type PlannedOperation,
  type SettledState,
  type AuditRecord,
  type TransitionExtras,
  operationsForRun,
  resolveOperation,
  uncertainAfterRestart,
  uncertainRunIds,
  type RunOperations,
} from './save/operations.js'
export {
  saveRun,
  hasVerifiedManifest,
  type SaveRunInput,
  type SaveRunDeps,
  type SaveOutcome,
  type WorkspaceFile,
} from './save/save-run.js'
export { reconcileOperation, type Reconciler, type ReconcileVerdict } from './save/reconcile.js'
export { runOnce, unblockOperation, type OnceOutcome } from './save/once.js'
export {
  readUncertainOperations,
  readUncertainOperationList,
  readLastBackupAgeMs,
  type UncertainOperation,
} from './read/status.js'
export { archiveRun } from './save/archive-run.js'
export { verifyManifest } from './save/verify.js'
export {
  InMemoryObjectStore,
  createS3ObjectStore,
  type ObjectStore,
  type S3Config,
} from './save/storage.js'
export type { ReplicaPoint, ReplicaPort } from './restore/port.js'
export {
  selectReplicaPoint,
  readReplicaAgeMs,
  restoreFromReplica,
  type RestoreDeps,
  type RestoreOutcome,
} from './restore/replica.js'
export { FakeReplica } from './restore/fakes.js'
