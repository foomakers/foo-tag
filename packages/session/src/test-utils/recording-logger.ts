import type { Logger } from '@learnn/shared'

export interface RecordedLog {
  obj: Record<string, unknown>
  msg: string | undefined
}

/** A minimal Logger that records its `info` calls, for asserting structured logs. */
export function recordingLogger(): { logger: Logger; records: RecordedLog[] } {
  const records: RecordedLog[] = []
  const info = (obj: unknown, msg?: string): void => {
    records.push({ obj: obj as Record<string, unknown>, msg })
  }
  const noop = (): void => {}
  const logger = {
    info,
    error: noop,
    warn: noop,
    debug: noop,
    trace: noop,
    fatal: noop,
  } as unknown as Logger
  return { logger, records }
}
