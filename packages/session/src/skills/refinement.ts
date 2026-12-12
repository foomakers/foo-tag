import type { WriteRecord } from '@learnn/collaboration'
import { refinementUpdate } from '@learnn/connectors'
import { parseBacklogQuery } from '../backlog.js'
import type { SkillRunInvocation } from './dispatch.js'

export function confirmedWrites(
  invocation: SkillRunInvocation,
  output: string,
  confirmed: (key: string, target: string, number: number, url: string) => boolean,
): WriteRecord[] {
  const { repo, input, grants } = invocation
  const { issueNumber } = parseBacklogQuery(input)
  if (!issueNumber || !grants.connectors.includes('github') || !grants.levels.includes('write'))
    return []
  const { key, target, url } = refinementUpdate(repo, issueNumber, output)
  if (!confirmed(key, target, issueNumber, url)) return []
  return [
    { kind: 'refinement.issue-updated', summary: 'Updated issue', issue: { title: target, url } },
  ]
}
