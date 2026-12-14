/** One diagnostic result: a named pass/fail with an actionable detail. */
export interface Check {
  readonly name: string
  readonly ok: boolean
  readonly detail: string
}

export const pass = (name: string, detail: string): Check => ({ name, ok: true, detail })
export const fail = (name: string, detail: string): Check => ({ name, ok: false, detail })

/** What every command returns: text for stdout and the process exit code. */
export interface CommandResult {
  readonly output: string
  readonly code: number
}
