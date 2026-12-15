export const packageName = '@learnn/integrity'
export { INTEGRITY_MIGRATIONS, runIntegrityMigrations } from './save/schema.js'
export {
  recordOperation,
  operationsForRun,
  resolveOperation,
  type OperationRow,
  type OperationStatus,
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
export { runOnce, unblockOperation, type OnceOutcome } from './save/once.js'
export { readUncertainOperations, readLastBackupAgeMs } from './read/status.js'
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
