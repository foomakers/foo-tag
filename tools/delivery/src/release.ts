// `learnn-release`: tags-only versioning. On a clean `main`, cut an annotated tag and
// generate release notes; optionally publish a GitHub Release. Idempotent — a HEAD that
// already carries the latest tag is a no-op. No changesets (tech-stack-initial decision).

import { commitSubjectsSince, listTags, readRepoState } from './git.js'
import { generateNotes } from './notes.js'
import { releasePreflight } from './preflight.js'
import type { CommandRunner, Logger } from './types.js'
import { computeNextTag, latestTag, type Bump } from './version.js'

export interface ReleaseDeps {
  run: CommandRunner
  log: Logger
}

export interface ReleaseOptions {
  bump: Bump
  seedVersion: string
  publishGithubRelease: boolean
}

export interface ReleaseOutcome {
  status: 'released' | 'exists' | 'refused'
  tag: string | null
  failures: readonly string[]
}

export function createRelease(deps: ReleaseDeps, options: ReleaseOptions): ReleaseOutcome {
  const { run, log } = deps
  const state = readRepoState(run)
  const tags = listTags(run)
  const latest = latestTag(tags)

  if (latest && state.tagsAtHead.includes(latest)) {
    log.info(`already released: HEAD carries ${latest}; nothing to do`)
    return { status: 'exists', tag: latest, failures: [] }
  }

  const pf = releasePreflight(state)
  if (!pf.ok) {
    pf.failures.forEach(f => log.error(f))
    return { status: 'refused', tag: null, failures: pf.failures }
  }

  const tag = computeNextTag(tags, options.bump, options.seedVersion)
  const notes = generateNotes({
    tag,
    previousTag: latest,
    commitSubjects: commitSubjectsSince(run, latest),
  })
  run('git', ['tag', '-a', tag, '-m', notes])
  log.info(`created annotated tag ${tag}`)

  if (options.publishGithubRelease) {
    run('git', ['push', 'origin', tag])
    run('gh', ['release', 'create', tag, '--title', tag, '--notes', notes])
    log.info(`published GitHub release ${tag}`)
  }
  return { status: 'released', tag, failures: [] }
}
