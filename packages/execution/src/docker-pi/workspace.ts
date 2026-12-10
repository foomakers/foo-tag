import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { GitLocalCopy } from '../repository-workspace/git-local-copy.js'
import type { GitRunner } from '../repository-workspace/git-runner.js'
import type { PrepareWorkspace } from './provider.js'

export interface GitWorkspaceOptions {
  /** Host dir under which each job gets its own clone. */
  readonly root: string
  /** Authenticated read-only clone URL for a repo. */
  readonly cloneUrl: (repo: string) => string
  readonly branch: string
  readonly git?: GitRunner
}

/** Per-job clone at the service-recorded commit, reusing `GitLocalCopy`. */
export function gitWorkspace(options: GitWorkspaceOptions): PrepareWorkspace {
  return async (repo, commit) => {
    const dir = join(options.root, randomUUID())
    const copy = await GitLocalCopy.open({
      dir,
      cloneUrl: options.cloneUrl(repo),
      branch: options.branch,
      ...(options.git === undefined ? {} : { git: options.git }),
    })
    await copy.refresh(commit)
    return dir
  }
}
