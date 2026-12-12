import type { WriteRecord } from '@learnn/collaboration'
import type { writeRefinedIssue } from '@learnn/execution'
import type { SkillRunInvocation } from './dispatch.js'

export function refinementTarget({ skill, grants, input }: SkillRunInvocation) {
  if (skill !== 'refine' && skill !== 'pair-process-refine-story') return
  if (!grants.connectors.includes('github') || !grants.levels.includes('write')) return
  const number = Number(/^(?:#|issue\s+)([1-9]\d*)$/i.exec(input)?.[1])
  return Number.isSafeInteger(number) ? number : undefined
}

export function refinementProposal(invocation: SkillRunInvocation, output: string) {
  const issueNumber = refinementTarget(invocation)
  if (!issueNumber) return
  try {
    const { summary, refinedBody } = JSON.parse(output) as {
      summary: unknown
      refinedBody: unknown
    }
    if (typeof summary !== 'string' || typeof refinedBody !== 'string' || !refinedBody.trim())
      return
    return { repo: invocation.repo, issueNumber, refinedBody, summary }
  } catch {
    return
  }
}

export function confirmedWrites(
  runId: string,
  receipt: Awaited<ReturnType<typeof writeRefinedIssue>>,
): WriteRecord[] {
  if (!receipt || receipt.runId !== runId) return []
  return [
    {
      kind: 'refinement.issue-updated',
      summary: 'Updated issue',
      issue: { title: receipt.target, url: receipt.result.url },
    },
  ]
}
