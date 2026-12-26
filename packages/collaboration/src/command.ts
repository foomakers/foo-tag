/**
 * Thread command parsing and authorization for `stop`/`resume` (collaboration.md:
 * command grammar; "commands authorized by user ID, never by name or
 * text"). Parsing and authorization are pure and side-effect-free — an
 * unauthorized command changes nothing (AC6).
 */

/** The stop/resume thread commands this story adds to the grammar. */
export type ThreadCommand = 'stop' | 'resume'

/** Parse a thread message into a stop/resume command, or `null` if it is neither. */
export function parseThreadCommand(text: string): ThreadCommand | null {
  const trimmed = text.trim().toLowerCase()
  if (trimmed === 'stop') return 'stop'
  if (trimmed === 'resume') return 'resume'
  return null
}

/** Keep the name's original case. A sentence starting with "restore" is still a request. */
export function parseRestoreCommand(text: string): string | null {
  return /^restore\s+(\S+)$/i.exec(text.trim())?.[1] ?? null
}

/**
 * Authorize a command by user ID against the channel allowlist — never by
 * name or message text (collaboration.md Security).
 */
export function isCommandAuthorized(userId: string, allowlist: readonly string[]): boolean {
  return allowlist.includes(userId)
}
