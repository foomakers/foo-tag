/** The explicit read-only Linear operations the connector is allowed to perform. */
export const LINEAR_READ_OPERATIONS = ['listIssues', 'getIssue'] as const
export type LinearReadOperation = (typeof LINEAR_READ_OPERATIONS)[number]

const READ_OPERATION_SET: ReadonlySet<string> = new Set(LINEAR_READ_OPERATIONS)

/** True only for an operation in the explicit read-only allow-list. */
export function isLinearReadOperation(op: string): op is LinearReadOperation {
  return READ_OPERATION_SET.has(op)
}

/** Reject any operation not in the read-only allow-list — there is no mutation path. */
export function assertLinearReadOperation(op: string): asserts op is LinearReadOperation {
  if (!isLinearReadOperation(op)) {
    throw new Error(`linear connector operation not allowed (read-only): ${op}`)
  }
}
