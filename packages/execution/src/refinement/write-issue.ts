import { refinementUpdate, type WrittenIssue } from '@learnn/connectors'
import { recordedWrite, type OperationsStore } from '@learnn/integrity'

interface RefinementWriteDeps {
  operations: OperationsStore
  writeApi: { updateIssue(number: number, body: string): Promise<WrittenIssue | undefined> }
}

/** Update-only path from #29. The sandbox supplies content, never the destination or credentials. */
export async function writeRefinedIssue(
  deps: RefinementWriteDeps,
  req: { runId: string; repo: string; issueNumber: number; refinedBody: string },
) {
  const { repo, issueNumber, refinedBody } = req
  const { key, target, url } = refinementUpdate(repo, issueNumber, refinedBody)
  return recordedWrite(
    deps.operations,
    {
      runId: req.runId,
      connector: 'github',
      operation: 'updateIssue',
      idempotencyKey: key,
      target,
    },
    async () => {
      const issue = await deps.writeApi.updateIssue(issueNumber, refinedBody)
      if (issue && (issue.number !== issueNumber || issue.url !== url))
        throw new Error('Unconfirmed issue update')
      return issue
    },
  )
}
