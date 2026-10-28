import type { GroundingResult, ReadSource } from '../repository-workspace/source-selection.js'

const SOURCE_NOTE: Record<Exclude<ReadSource, 'none'>, string> = {
  'local-current': 'Grounded in the local copy (up to date).',
  refreshed: 'Grounded in the local copy (refreshed from the remote head).',
  'github-api': 'Grounded via the GitHub API.',
  'local-unconfirmed': 'Grounded in the local copy — could not confirm it is up to date.',
}

/** The statement used when no source could ground the answer (AC-4). */
export const CANNOT_GROUND =
  "I can't ground an answer from the repository right now — no usable source."

/**
 * Compose the in-thread reply: the coordinator's answer, a note stating which
 * source grounded it, and the files cited (AC-1, AC-2, AC-4). When no source was
 * usable, the reply states the inability to ground — no fabricated answer.
 */
export function composeGroundedReply(answer: string, result: GroundingResult): string {
  if (result.source === 'none' || !result.grounded) {
    return CANNOT_GROUND
  }
  const note = SOURCE_NOTE[result.source]
  const citations =
    result.files.length > 0
      ? `Sources: ${result.files.map(f => f.path).join(', ')}`
      : 'Sources: none cited'
  return `${answer.trim()}\n\n${note}\n${citations}`
}
