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
} from './save/operations.js'
export {
  saveRun,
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
