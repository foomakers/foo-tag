export { checkFreshness, type Freshness } from './repository-workspace/freshness.js'
export type { LocalCopy } from './repository-workspace/local-copy.js'
export {
  selectAndRead,
  type FileRead,
  type GroundingResult,
  type ReadSource,
  type SourceSelectionDeps,
} from './repository-workspace/source-selection.js'
export { composeGroundedReply, CANNOT_GROUND } from './coordinator/reply.js'
export {
  GitLocalCopy,
  PathNotInRepositoryError,
  type GitLocalCopyOptions,
} from './repository-workspace/git-local-copy.js'
export {
  GitCommandError,
  nodeGitRunner,
  type GitResult,
  type GitRunner,
} from './repository-workspace/git-runner.js'
export {
  groundFromLocalCopy,
  composeLocalCopyReply,
  type LocalGroundingDeps,
  type LocalGroundingResult,
  type LocalSource,
} from './repository-workspace/ground-local-copy.js'
