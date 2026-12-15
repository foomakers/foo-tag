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

/** Top-level field names of a selection-set body. */
function rootFields(body: string): string[] {
  const roots: string[] = []
  let depth = 0
  for (const m of body.matchAll(/[{}()]|(\w+)\s*(?=[({])/g)) {
    if (m[0] === '{' || m[0] === '(') depth++
    else if (m[0] === '}' || m[0] === ')') depth--
    else if (depth === 0 && m[1]) roots.push(m[1])
  }
  return roots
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
  const roots = rootFields(body)
  if (!roots.length) throw new Error('linear operation not allowed: empty mutation')
  for (const root of roots) assertLinearWriteOperation(root)
  if (/\b(?:issueDelete|issueArchive|\w+Delete|\w+Archive)\b/.test(body))
    throw new Error('linear operation not allowed: destructive field')
}
