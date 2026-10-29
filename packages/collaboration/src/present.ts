/** In-thread presentation of a generated answer. */
export function presentAnswer(text: string): string {
  return text.trim()
}

/** In-thread presentation of an error, surfaced to the user without leaking internals. */
export function presentError(botName: string): string {
  return `${botName} couldn't generate a reply right now. Please try again.`
}

/**
 * In-thread presentation of a triage deferral: the request needs a sandbox the
 * bot cannot start yet. Names what is deferred and is explicit that nothing was
 * created (sandbox creation lands in a later story).
 */
export function presentSandboxNeeded(deferred: string): string {
  return `I can only answer read-only questions here right now. This needs a sandbox I can't start yet: ${deferred}. I haven't created one — that's coming in a later update.`
}

/** In-thread presentation of a mixed request: the read-only answer plus the deferred part. */
export function presentMixed(answer: string, deferred: string): string {
  return `${presentAnswer(answer)}\n\nThe rest needs a sandbox I can't start yet: ${deferred}. I haven't created one.`
}

/** In-thread presentation asking for more detail on an empty or non-actionable mention. */
export function presentClarification(botName: string): string {
  return `${botName} needs a bit more detail — what would you like help with?`
}
