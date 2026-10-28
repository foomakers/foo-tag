// `learnn-deploy`: deploy a tagged release to the local macOS host. Fail-closed preflight
// (clean tree, tagged HEAD, provider prerequisites), then a host build of the checkout and a
// clean service restart (stop then start) so the dogfooding bot answers from the new build.
// The env file is never bundled — it stays host-local and git-ignored (infrastructure.md).

import { readRepoState } from './git.js'
import { deployPreflight } from './preflight.js'
import { checkPrereqs } from './prereq.js'
import type { Command, CommandRunner, Logger, PrereqProbes, Provider } from './types.js'

export interface DeployDeps {
  run: CommandRunner
  log: Logger
  probes: PrereqProbes
}

export interface DeployOptions {
  provider: Provider
  buildCommand: Command
  stopCommand: Command
  startCommand: Command
}

export interface DeployOutcome {
  status: 'deployed' | 'refused'
  tag: string | null
  failures: readonly string[]
}

function refuse(log: Logger, failures: readonly string[]): DeployOutcome {
  failures.forEach(f => log.error(f))
  return { status: 'refused', tag: null, failures }
}

export function runDeploy(deps: DeployDeps, options: DeployOptions): DeployOutcome {
  const { run, log, probes } = deps
  const state = readRepoState(run)
  const prereq = checkPrereqs(options.provider, probes)
  const pf = deployPreflight(state, prereq)
  if (!pf.ok) return refuse(log, pf.failures)

  log.info('preflight passed; building the service from the checkout')
  const build = run(options.buildCommand.cmd, options.buildCommand.args)
  if (build.code !== 0)
    return refuse(log, ['refused: host build failed; previous version untouched'])

  // Replace cleanly: stop tolerates a not-running service (idempotent), then start the new build.
  run(options.stopCommand.cmd, options.stopCommand.args)
  const start = run(options.startCommand.cmd, options.startCommand.args)
  if (start.code !== 0) return refuse(log, ['refused: service start failed after build'])

  const tag = state.tagsAtHead[0] ?? null
  log.info(`deployed ${tag ?? 'HEAD'}; service restarted from the new build`)
  return { status: 'deployed', tag, failures: [] }
}
