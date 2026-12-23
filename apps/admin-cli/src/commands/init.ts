import { boundRepo } from '@learnn/collaboration'
import { loadSandboxConfig, type AppConfig } from '@learnn/shared'
import { ZodError } from 'zod'
import { bootstrapConfig } from '../bootstrap.js'
import { fail, pass, type Check, type CommandResult } from '../check.js'
import { reachability, type Deps } from '../probes.js'
import { runChecks } from '../render.js'

function bindingCheck(config: AppConfig): Check {
  const bad = config.channels.find(
    ({ channelId }) => !/^[^/\s]+\/[^/\s]+$/.test(boundRepo(config, channelId) ?? ''),
  )
  if (bad)
    return fail('binding', `channel ${bad.channelId} must bind to owner/repo, got "${bad.repo}"`)
  return pass(
    'binding',
    config.channels.map(b => `${b.channelId} -> ${b.repo}`).join(', ') || 'no channels bound',
  )
}

function sandboxCheck(env: NodeJS.ProcessEnv): Check {
  try {
    const { provider } = loadSandboxConfig(env)
    return pass(
      'sandbox',
      `provider ${provider} (config only; live docker-pi probe deferred to #6)`,
    )
  } catch (err) {
    const detail =
      err instanceof ZodError
        ? err.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; ')
        : String(err)
    return fail(
      'sandbox',
      `invalid config: ${detail}; set SANDBOX_PROVIDER to managed-agents or docker-pi`,
    )
  }
}

/** `agent init`: validate every surface; read-only. */
export async function init(deps: Deps): Promise<CommandResult> {
  const { value: config, check } = bootstrapConfig(deps.env)
  if (!config) return runChecks([check])
  const [slack, connectors, storage] = await reachability(config, deps)
  return runChecks([
    check,
    slack,
    bindingCheck(config),
    ...connectors,
    storage,
    sandboxCheck(deps.env),
  ])
}
