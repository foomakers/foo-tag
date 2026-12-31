/** A verified, per-run terminal running the unmodified Claude binary outside the workspace. */
export interface PrivateClaudeTerminal {
  /** Native provider interaction is visible only to the verified terminal owner. */
  authenticate(args: readonly string[], signal: AbortSignal): Promise<boolean>
  status(args: readonly string[], signal: AbortSignal): Promise<unknown>
  logout(args: readonly string[]): Promise<boolean>
  /** Terminates the terminal and destroys its private home, including on failure. */
  dispose(): Promise<void>
}

type LogoutResult = 'logged-out' | 'logout-unconfirmed' | 'cleanup-unconfirmed'

function subscriptionStatus(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false
  const status = value as { loggedIn?: unknown; authMethod?: unknown; apiProvider?: unknown }
  return (
    status.loggedIn === true &&
    status.authMethod === 'claude.ai' &&
    status.apiProvider === 'firstParty'
  )
}

function assertRefusalCleanup(result: LogoutResult, attempted: boolean) {
  if (result === 'cleanup-unconfirmed') throw new Error('Claude Code cleanup unconfirmed')
  if (attempted && result === 'logout-unconfirmed')
    throw new Error('Claude Code logout unconfirmed')
}

export async function claudeSubscriptionLogin(
  terminal: PrivateClaudeTerminal,
  expiresAt: number,
  signal: AbortSignal,
) {
  let closing: Promise<LogoutResult> | undefined
  const disconnect = () => {
    closing ??= (async () => {
      let loggedOut = false
      try {
        loggedOut = await terminal.logout(['auth', 'logout'])
      } catch {
        // The private home still needs cleanup.
      }
      try {
        await terminal.dispose()
        return loggedOut ? 'logged-out' : 'logout-unconfirmed'
      } catch {
        return 'cleanup-unconfirmed'
      }
    })()
    return closing
  }
  let attempted = false
  try {
    if (Number.isFinite(expiresAt) && !signal.aborted) {
      attempted = true
      if (
        (await terminal.authenticate(['auth', 'login'], signal)) &&
        !signal.aborted &&
        subscriptionStatus(await terminal.status(['auth', 'status'], signal)) &&
        !signal.aborted
      )
        return { expiresAt, disconnect }
    }
  } catch {
    // Native CLI diagnostics can contain private terminal data.
  }
  assertRefusalCleanup(await disconnect(), attempted)
  return undefined
}
