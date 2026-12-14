import type { Logger } from '@learnn/shared'

export interface RecordedLog {
  obj: Record<string, unknown>
  msg: string | undefined
}

/** Capture structured info and error logs separately. */
export function recordingLogger() {
  const records: RecordedLog[] = []
  const errors: RecordedLog[] = []
  const record = (entries: RecordedLog[]) => (obj: Record<string, unknown>, msg?: string) => {
    entries.push({ obj, msg })
  }
  const noop = (): void => {}
  const logger = {
    info: record(records),
    error: record(errors),
    warn: noop,
    debug: noop,
    trace: noop,
    fatal: noop,
  } as unknown as Logger
  return { logger, records, errors }
}
