import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import type { LocalCopy } from './local-copy.js'
import { git, nodeGitRunner, type GitRunner } from './git-runner.js'

/**
 * A requested path is not in the repository (outside the copy, or absent). Carries
 * the requested path only — never an fs path or errno — so a reply can state the
 * path gracefully without leaking the filesystem (AC-5).
 */
export class PathNotInRepositoryError extends Error {
  constructor(readonly path: string) {
    super(`path not in repository: ${path}`)
    this.name = 'PathNotInRepositoryError'
  }
}

export interface GitLocalCopyOptions {
  /** Absolute path of the local clone directory (created on first clone). */
  dir: string
  /** Authenticated read-only clone URL (from a `RepositoryCloneSource`). */
  cloneUrl: string
  /** Branch the copy tracks. */
  branch: string
  /** Shallow clone depth (default 1 — keep refresh within the job-start budget). */
  depth?: number
  /** Injected git runner (default real git). */
  git?: GitRunner
}

/**
 * The coordinator's git-backed local copy of a bound repository (Repository
 * Workspace, #10). Read-only toward the repository: the only mutation is
 * `refresh`, a shallow clone (when absent) or fetch+checkout (when stale) at a
 * recorded commit. Nothing in the repository is executed; files are read with
 * `fs` only (AC-3).
 */
export class GitLocalCopy implements LocalCopy {
  private readonly dir: string
  private readonly cloneUrl: string
  private readonly branch: string
  private readonly depth: number
  private readonly runner: GitRunner
  private commit: string | null

  private constructor(opts: GitLocalCopyOptions, commit: string | null) {
    this.dir = opts.dir
    this.cloneUrl = opts.cloneUrl
    this.branch = opts.branch
    this.depth = opts.depth ?? 1
    this.runner = opts.git ?? nodeGitRunner
    this.commit = commit
  }

  /**
   * Open a local copy, detecting an existing clone at `dir` and seeding the
   * recorded commit from its HEAD; a directory with no clone reads as absent.
   */
  static async open(opts: GitLocalCopyOptions): Promise<GitLocalCopy> {
    const runner = opts.git ?? nodeGitRunner
    let commit: string | null = null
    if (existsSync(resolve(opts.dir, '.git'))) {
      try {
        commit = await git(runner, ['rev-parse', 'HEAD'], opts.dir)
      } catch {
        commit = null
      }
    }
    return new GitLocalCopy(opts, commit)
  }

  recordedCommit(): string | null {
    return this.commit
  }

  async refresh(remoteHead: string): Promise<void> {
    const depth = String(this.depth)
    if (this.commit === null) {
      await git(this.runner, [
        'clone',
        '--depth',
        depth,
        '--branch',
        this.branch,
        '--single-branch',
        this.cloneUrl,
        this.dir,
      ])
    } else {
      // Point origin at the freshly authenticated cloneUrl before fetching: the
      // origin URL persisted in .git/config carries the clone-time token, which
      // expires (~1h). A reopened copy must fetch with the CURRENT token or it can
      // never refresh once the clone-time token lapses (AC-2, r0-1).
      await git(this.runner, ['remote', 'set-url', 'origin', this.cloneUrl], this.dir)
      await git(this.runner, ['fetch', '--depth', depth, 'origin', this.branch], this.dir)
    }
    // The branch can advance past the pinned skill snapshot before the shallow clone.
    const pinned = await this.runner(['cat-file', '-e', `${remoteHead}^{commit}`], this.dir)
    if (pinned.exitCode !== 0) {
      await git(
        this.runner,
        ['fetch', '--depth', depth, '--no-write-fetch-head', 'origin', remoteHead],
        this.dir,
      )
    }
    await git(this.runner, ['checkout', '--detach', remoteHead], this.dir)
    this.commit = await git(this.runner, ['rev-parse', 'HEAD'], this.dir)
  }

  async readFile(path: string): Promise<string> {
    const abs = resolve(this.dir, path)
    const rel = relative(this.dir, abs)
    if (isAbsolute(rel) || rel === '' || rel.startsWith('..' + sep) || rel === '..') {
      throw new PathNotInRepositoryError(path)
    }
    try {
      return await readFile(abs, 'utf8')
    } catch {
      throw new PathNotInRepositoryError(path)
    }
  }
}
