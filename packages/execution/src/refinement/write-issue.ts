import { refinementUpdate, type WrittenIssue } from '@learnn/connectors'
import { recordedWrite, type OperationsStore } from '@learnn/integrity'

interface RefinementWriteDeps {
  operations: OperationsStore
  writeApi: { updateIssue(number: number, body: string): Promise<WrittenIssue | undefined> }
}

/** Update-only path from #29. The sandbox supplies content, never the destination or credentials. */
export async function writeRefinedIssue(
  deps: RefinementWriteDeps,
  req: { repo: string; issueNumber: number; refinedBody: string },
): Promise<void> {
  const { repo, issueNumber, refinedBody } = req
  const { key, target } = refinementUpdate(repo, issueNumber, refinedBody)
  await recordedWrite(
    deps.operations,
    { connector: 'github', operation: 'updateIssue', idempotencyKey: key, target },
    async () => {
      const issue = await deps.writeApi.updateIssue(issueNumber, refinedBody)
      return issue ? { ok: true, result: JSON.stringify(issue) } : { ok: false }
    },
  )
}
