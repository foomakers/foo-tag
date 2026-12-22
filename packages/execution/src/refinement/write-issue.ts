import { refinementUpdate, type WrittenIssue } from '@learnn/connectors'
import { runOnce } from '@learnn/integrity'
import { integrityStore, type Db } from '@learnn/storage-sqlite'

interface RefinementWriteDeps {
  db: Db
  writeApi: { updateIssue(number: number, body: string): Promise<WrittenIssue | undefined> }
}

/** Update-only path from #29. The sandbox supplies content, never the destination or credentials. */
export async function writeRefinedIssue(
  deps: RefinementWriteDeps,
  req: { runId: string; repo: string; issueNumber: number; refinedBody: string },
) {
  const { repo, issueNumber, refinedBody } = req
  const { key, target, url } = refinementUpdate(repo, issueNumber, refinedBody)
  // Shared `operation_keys` ledger: an unknown outcome stays `started` and blocks a byte-identical re-run; a new body yields a new key.
  const outcome = await runOnce(
    integrityStore(deps.db),
    key,
    { runId: req.runId, type: 'github.updateIssue' },
    async () => {
      const issue = await deps.writeApi.updateIssue(issueNumber, refinedBody)
      if (!issue) throw Object.assign(new Error('Issue update rejected'), { status: 422 })
      if (issue.number !== issueNumber || issue.url !== url)
        throw new Error('Unconfirmed issue update')
      return issue
    },
  )
  if (outcome.executed) return { runId: req.runId, target, result: outcome.value }
  return undefined
}
