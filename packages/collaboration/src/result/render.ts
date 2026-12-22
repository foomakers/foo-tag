import { link } from '@learnn/shared'
import type { FinalResult } from './result.types.js'

/** A file withheld from the attachments, with the surfaced reason (AC-2). */
export interface WithheldFile {
  readonly name: string
  readonly reason: string
}

/**
 * Render the final-result model as the thread message text (AC-1, AC-2): the
 * summary, the tools read, the writes made, the issue links, and any withheld
 * `/out` files with their reason. Pure presentation — no secret material is
 * present in the model or the withheld reasons, so none can appear here.
 */
export function renderFinalResult(
  result: FinalResult,
  withheld: readonly WithheldFile[] = [],
): string {
  const lines: string[] = [result.summary]
  if (result.toolsRead.length > 0) {
    lines.push('', `*Tools read:* ${result.toolsRead.join(', ')}`)
  }
  if (result.writes.length > 0) {
    lines.push('', '*Writes made:*')
    for (const write of result.writes) {
      lines.push(
        write.issue
          ? `• ${write.summary} — ${link(write.issue.title, write.issue.url)}`
          : `• ${write.summary}`,
      )
    }
  }
  if (result.issueLinks.length > 0) {
    lines.push('', '*Issues:*')
    for (const issue of result.issueLinks) lines.push(`• ${link(issue.title, issue.url)}`)
  }
  if (withheld.length > 0) {
    lines.push('', '*Withheld (not attached):*')
    for (const file of withheld) lines.push(`• ${file.name} — ${file.reason}`)
  }
  return lines.join('\n')
}

/** The thread message when the verified save did not complete — never "done" (AC-4). */
export function renderSaveFailure(reason: string): string {
  return `I couldn't save and verify this run (${reason}), so I'm not posting a result. The run is marked checkpoint_failed and the failure is recorded.`
}

/** The thread message when the save verified but the upload failed — never "done" (AC-4). */
export function renderPublishFailure(reason: string): string {
  return `The run was saved and verified, but posting the result failed (${reason}). I'm not claiming it's done.`
}
