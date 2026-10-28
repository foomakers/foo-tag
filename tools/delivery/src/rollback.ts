// `learnn-rollback`: restore the previous running version after a bad deploy. Resolves the
// previous tag and redeploys it with the same T-3 deploy mechanics (same fail-closed guards).

import { listTags, readRepoState } from './git.js'
import { runDeploy, type DeployDeps, type DeployOptions, type DeployOutcome } from './deploy.js'
import { latestTag, parseTag, previousTag } from './version.js'

export function runRollback(deps: DeployDeps, options: DeployOptions): DeployOutcome {
  const { run, log } = deps
  const tags = listTags(run)
  const state = readRepoState(run)
  const current = state.tagsAtHead.find(t => parseTag(t) !== null) ?? latestTag(tags)
  if (!current) {
    const failures = ['refused: no current tag to roll back from']
    log.error(failures[0]!)
    return { status: 'refused', tag: null, failures }
  }

  const prev = previousTag(tags, current)
  if (!prev) {
    const failures = [`refused: no previous tag before ${current} to roll back to`]
    log.error(failures[0]!)
    return { status: 'refused', tag: null, failures }
  }

  log.info(`rolling back ${current} → ${prev}`)
  const checkout = run('git', ['checkout', prev])
  if (checkout.code !== 0) {
    const failures = [`refused: could not check out previous tag ${prev}`]
    log.error(failures[0]!)
    return { status: 'refused', tag: null, failures }
  }
  return runDeploy(deps, options)
}
