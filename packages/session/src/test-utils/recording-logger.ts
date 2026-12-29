import type { Logger } from '@learnn/shared'

export interface RecordedLog {
  obj: Record<string, unknown>
  msg: string | undefined
}

/** Capture structured info and error logs separately; every other level goes to `others`. */
export function recordingLogger() {
  const records: RecordedLog[] = []
  const errors: RecordedLog[] = []
  const others: RecordedLog[] = []
  const record = (entries: RecordedLog[]) => (obj: Record<string, unknown>, msg?: string) => {
    entries.push({ obj, msg })
  }
  const logger = {
    info: record(records),
    error: record(errors),
    warn: record(others),
    debug: record(others),
    trace: record(others),
    fatal: record(others),
  } as unknown as Logger
  return { logger, records, errors, others }
}
