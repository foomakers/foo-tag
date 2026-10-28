/** In-thread presentation of a generated answer. */
export function presentAnswer(text: string): string {
  return text.trim()
}

/** In-thread presentation of an error, surfaced to the user without leaking internals. */
export function presentError(botName: string): string {
  return `${botName} couldn't generate a reply right now. Please try again.`
}
