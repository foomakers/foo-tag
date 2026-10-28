import type { GitHubReadApi, RepoRef } from '@learnn/connectors'
import { checkFreshness } from './freshness.js'
import type { LocalCopy } from './local-copy.js'

/** Which source grounded the answer, as surfaced in the reply (T-5). */
export type ReadSource =
  | 'local-current' // AC-1: local copy up to date, read directly (no refresh)
  | 'refreshed' // AC-2: stale local copy refreshed per #10, then read
  | 'github-api' // AC-2: no local copy, read via the GitHub API
  | 'local-unconfirmed' // AC-4: freshness unconfirmed, existing local copy used
  | 'none' // AC-4: no usable source — cannot ground

export interface FileRead {
  path: string
  content: string
}

export interface GroundingResult {
  source: ReadSource
  /** Files read and cited; empty when nothing could be grounded. */
  files: FileRead[]
  /** True when a source produced content to ground the answer. */
  grounded: boolean
}

export interface SourceSelectionDeps {
  local: LocalCopy
  github: GitHubReadApi
}

async function readFromLocal(local: LocalCopy, paths: string[]): Promise<FileRead[]> {
  const files: FileRead[] = []
  for (const path of paths) {
    files.push({ path, content: await local.readFile(path) })
  }
  return files
}

async function readFromApi(
  github: GitHubReadApi,
  repo: RepoRef,
  ref: string,
  paths: string[],
): Promise<FileRead[] | null> {
  const files: FileRead[] = []
  for (const path of paths) {
    const read = await github.readFile(repo, path, ref)
    if (!read.ok) return null
    files.push({ path, content: read.value })
  }
  return files
}

/**
 * Choose the read source from the freshness result and read the requested files,
 * applying the freshness/API-failure fallback. Read-only throughout (AC-5):
 *
 * - up-to-date  → read the local copy directly, no refresh (AC-1, latency)
 * - stale       → refresh the local copy (per #10), then read it (AC-2)
 * - missing     → read via the GitHub API at the remote head (AC-2)
 * - unknown     → local copy present: use it with a freshness-unconfirmed marker;
 *                 absent: no usable source (AC-4)
 * - api read fails with no local copy → no usable source (AC-4)
 */
export async function selectAndRead(
  deps: SourceSelectionDeps,
  repo: RepoRef,
  paths: string[],
): Promise<GroundingResult> {
  const { local, github } = deps
  const freshness = await checkFreshness(local, github, repo)

  switch (freshness.status) {
    case 'up-to-date':
      return { source: 'local-current', files: await readFromLocal(local, paths), grounded: true }

    case 'stale': {
      await local.refresh(freshness.remoteHead)
      return { source: 'refreshed', files: await readFromLocal(local, paths), grounded: true }
    }

    case 'missing': {
      const files = await readFromApi(github, repo, freshness.remoteHead, paths)
      if (files === null) return { source: 'none', files: [], grounded: false }
      return { source: 'github-api', files, grounded: true }
    }

    case 'unknown': {
      if (local.recordedCommit() === null) {
        return { source: 'none', files: [], grounded: false }
      }
      return {
        source: 'local-unconfirmed',
        files: await readFromLocal(local, paths),
        grounded: true,
      }
    }
  }
}
