// Thin read helpers over the injected CommandRunner, so the orchestrators reason about a
// RepoState rather than parsing git output inline. No writes live here.

import type { CommandRunner, RepoState } from './types.js'

function lines(out: string): string[] {
  return out
    .split('\n')
    .map(s => s.trim())
    .filter(Boolean)
}

export function readRepoState(run: CommandRunner): RepoState {
  const branch = run('git', ['rev-parse', '--abbrev-ref', 'HEAD']).stdout.trim()
  const status = run('git', ['status', '--porcelain']).stdout
  const tagsAtHead = lines(run('git', ['tag', '--points-at', 'HEAD']).stdout)
  return { branch, clean: status.trim() === '', tagsAtHead }
}

export function listTags(run: CommandRunner): string[] {
  return lines(run('git', ['tag', '--list']).stdout)
}

export function commitSubjectsSince(run: CommandRunner, from: string | null): string[] {
  const range = from ? `${from}..HEAD` : 'HEAD'
  return lines(run('git', ['log', '--format=%s', range]).stdout)
}
