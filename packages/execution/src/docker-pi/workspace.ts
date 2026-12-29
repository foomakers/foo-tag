import { randomUUID } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { GitLocalCopy } from '../repository-workspace/git-local-copy.js'
import { git, nodeGitRunner, type GitRunner } from '../repository-workspace/git-runner.js'
import type { PrepareWorkspace } from './provider.js'

export interface GitWorkspaceOptions {
  /** Host dir under which each job gets its own clone. */
  readonly root: string
  /** Authenticated read-only clone URL for a repo. */
  readonly cloneUrl: (repo: string) => string | Promise<string>
  /** Default: the repository's own. */
  readonly branch?: string | undefined
  readonly git?: GitRunner
}

/** Per-job clone at the service-recorded commit, reusing `GitLocalCopy`. */
export function gitWorkspace(options: GitWorkspaceOptions): PrepareWorkspace {
  return async (repo, commit) => {
    const dir = join(options.root, randomUUID())
    const url = await options.cloneUrl(repo)
    const runner = options.git ?? nodeGitRunner
    try {
      const copy = await GitLocalCopy.open({
        dir,
        cloneUrl: url,
        branch: options.branch,
        git: runner,
      })
      await copy.refresh(commit)
      // Preserve the workspace's clean remote for legacy transports too.
      const clean = URL.canParse(url) ? new URL(url) : undefined
      if (clean && (clean.username || clean.password)) {
        clean.username = ''
        clean.password = ''
        await git(runner, ['remote', 'set-url', 'origin', clean.href], dir)
      }
    } catch (e) {
      await rm(dir, { recursive: true, force: true })
      throw e
    }
    return dir
  }
}
