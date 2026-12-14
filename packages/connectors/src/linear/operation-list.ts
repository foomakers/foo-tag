/** The explicit Linear write operations (CN-01..04); every other mutation is rejected. */
export const LINEAR_WRITE_OPERATIONS = ['issueUpdate', 'issueCreate', 'commentCreate'] as const
export type LinearWriteOperation = (typeof LINEAR_WRITE_OPERATIONS)[number]

const WRITE_SET: ReadonlySet<string> = new Set(LINEAR_WRITE_OPERATIONS)

export function isLinearWriteOperation(op: string): op is LinearWriteOperation {
  return WRITE_SET.has(op)
}

export function assertLinearWriteOperation(op: string): asserts op is LinearWriteOperation {
  if (!isLinearWriteOperation(op)) throw new Error(`linear operation not allowed: ${op}`)
}

/**
 * Allow-list check on a GraphQL document, before any forward: a document without `mutation` is a
 * query (POST-for-read is still a read); a mutation must select only listed root fields.
 */
export function assertAllowedGraphql(document: string): void {
  if (!/^\s*mutation\b/.test(document)) {
    if (/\bmutation\b/.test(document))
      throw new Error('linear operation not allowed: mixed document')
    return
  }
  const body = document.slice(document.indexOf('{') + 1)
  const roots = [...body.matchAll(/(?:^|[\s{}])(\w+)\s*\(/g)].map(m => m[1]!)
  if (!roots.length) throw new Error('linear operation not allowed: empty mutation')
  assertLinearWriteOperation(roots[0]!)
  if (/\b(?:issueDelete|issueArchive|\w+Delete|\w+Archive)\b/.test(body))
    throw new Error('linear operation not allowed: destructive field')
}
