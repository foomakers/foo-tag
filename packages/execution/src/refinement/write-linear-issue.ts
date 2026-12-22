import { clientIssueId, linearWriteKey, type WrittenLinearIssue } from '@learnn/connectors'
import { runOnce } from '@learnn/integrity'
import { integrityStore, type Db } from '@learnn/storage-sqlite'

interface LinearWriteDeps {
  db: Db
  writeApi: {
    updateIssue(identifier: string, body: string): Promise<WrittenLinearIssue | undefined>
    createIssue(id: string, title: string, body: string): Promise<WrittenLinearIssue | undefined>
  }
}

export type LinearTarget = { kind: 'update'; identifier: string } | { kind: 'create' }

/**
 * Linear mirror of `writeRefinedIssue`. The sandbox supplies content, never destination or key.
 * An `operations` row (with the client-assigned id on create) exists before the mutation runs.
 */
export async function writeRefinedLinearIssue(
  deps: LinearWriteDeps,
  req: { runId: string; team: string; target: LinearTarget; refinedBody: string; title: string },
) {
  const { runId, team, target, refinedBody, title } = req
  if (!refinedBody.trim()) throw Object.assign(new Error('Empty refined body'), { status: 422 })
  const clientId = target.kind === 'create' ? clientIssueId(team, refinedBody) : undefined
  const name = target.kind === 'update' ? `${team}/${target.identifier}` : (clientId as string)
  const type = target.kind === 'update' ? 'linear.issueUpdate' : 'linear.issueCreate'
  const key = linearWriteKey(type, name, refinedBody)
  const outcome = await runOnce(
    integrityStore(deps.db),
    key,
    { runId, type, detail: target.kind === 'update' ? target.identifier : `id=${clientId}` },
    async () => {
      const issue =
        target.kind === 'update'
          ? await deps.writeApi.updateIssue(target.identifier, refinedBody)
          : await deps.writeApi.createIssue(clientId as string, title, refinedBody)
      if (!issue) throw Object.assign(new Error('Issue write rejected'), { status: 422 })
      if (target.kind === 'update' && issue.identifier !== target.identifier)
        throw new Error('Unconfirmed issue update')
      return issue
    },
  )
  if (outcome.executed) return { runId, target: issue(team, outcome.value), result: outcome.value }
  return undefined
}

const issue = (team: string, written: WrittenLinearIssue) => `${team}:${written.identifier}`
