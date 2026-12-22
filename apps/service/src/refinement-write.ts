import { githubIssueProxy, linearIssueProxy } from '@learnn/connectors'
import { writeRefinedIssue, writeRefinedLinearIssue } from '@learnn/execution'
import {
  linearRefinementProposal,
  refinementProposal,
  type SkillRunInvocation,
} from '@learnn/session'
import { integrityStore, type Db } from '@learnn/storage-sqlite'

export interface SkillTrackers {
  github?: boolean | undefined
  linear?: string | undefined
}

/** Writes a skill's refined result to the repository's declared tracker; never a cross-tracker write. */
export function refinementWriter(db: Db, repo: string) {
  const token = process.env['GITHUB_ISSUES_WRITE_TOKEN']?.trim()
  const linearToken = process.env['LINEAR_ISSUES_WRITE_TOKEN']?.trim()
  const writeApi = githubIssueProxy(repo, token)
  const integrity = integrityStore(db)

  async function viaGithub(inv: SkillRunInvocation, runId: string, output: string) {
    const proposal = refinementProposal(inv, output)
    if (!proposal) return {}
    const receipt =
      proposal.repo === repo && token
        ? await writeRefinedIssue({ integrity, writeApi }, { ...proposal, runId }).catch(
            () => undefined,
          )
        : undefined
    return { summary: proposal.summary, receipt }
  }

  async function viaLinear(inv: SkillRunInvocation, runId: string, output: string, team: string) {
    const proposal = linearRefinementProposal(inv, output)
    if (!proposal) return {}
    const receipt =
      inv.repo === repo && linearToken
        ? await writeRefinedLinearIssue(
            { integrity, writeApi: linearIssueProxy(team, linearToken) },
            {
              runId,
              team,
              target: proposal.target,
              refinedBody: proposal.refinedBody,
              title: proposal.summary,
            },
          ).catch(() => undefined)
        : undefined
    return { summary: proposal.summary, receipt }
  }

  return async (inv: SkillRunInvocation, runId: string, output: string, t: SkillTrackers) => {
    if (t.github) {
      const github = await viaGithub(inv, runId, output)
      if (github.summary !== undefined) return github
    }
    return t.linear ? viaLinear(inv, runId, output, t.linear) : {}
  }
}
