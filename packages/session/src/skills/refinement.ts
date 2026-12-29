import type { WriteRecord } from '@learnn/collaboration'
import type { LinearTarget } from '@learnn/execution'
import type { SkillRunInvocation } from './dispatch.js'

/** Only a repository skill writes to a tracker: a plugin's grants open nothing (ADR-023). */
export function refinementTarget({
  skill,
  plugin,
  grants,
  input,
}: Pick<SkillRunInvocation, 'skill' | 'plugin' | 'grants' | 'input'>) {
  if (plugin) return
  if (skill !== 'refine' && skill !== 'pair-process-refine-story') return
  if (!grants.connectors.includes('github') || !grants.levels.includes('write')) return
  const number = Number(/^(?:#|issue\s+)([1-9]\d*)$/i.exec(input)?.[1])
  return Number.isSafeInteger(number) ? number : undefined
}

const REFINE_SKILLS = ['refine', 'pair-process-refine-story']

/** Linear target: `ENG-12` updates that issue, `new` creates one. Nothing else selects a destination. */
export function linearRefinementTarget({
  skill,
  plugin,
  grants,
  input,
}: SkillRunInvocation): LinearTarget | undefined {
  if (plugin || !REFINE_SKILLS.includes(skill)) return
  if (!grants.connectors.includes('linear') || !grants.levels.includes('write')) return
  const text = input.trim()
  if (/^[A-Z][A-Z0-9]*-[1-9]\d*$/.test(text)) return { kind: 'update', identifier: text }
  return text.toLowerCase() === 'new' ? { kind: 'create' } : undefined
}

function parseProposal(output: string) {
  try {
    const { summary, refinedBody } = JSON.parse(output) as {
      summary: unknown
      refinedBody: unknown
    }
    if (typeof summary !== 'string' || typeof refinedBody !== 'string' || !refinedBody.trim())
      return
    return { summary, refinedBody }
  } catch {
    return
  }
}

export function linearRefinementProposal(invocation: SkillRunInvocation, output: string) {
  const target = linearRefinementTarget(invocation)
  const parsed = target && parseProposal(output)
  return parsed ? { target, ...parsed } : undefined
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
  receipt: { runId: string; target: string; result: { url: string } } | undefined,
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
