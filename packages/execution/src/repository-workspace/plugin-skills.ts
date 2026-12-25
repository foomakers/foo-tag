import type { StartJobRequest } from '../sandbox-provider.js'
import type { PluginSkill } from './skill-validator.js'

/** Tells the thread which plugin skills its sandbox starts without. */
export type ReportLeftOut = (
  request: StartJobRequest,
  leftOut: readonly PluginSkill[],
) => Promise<void>

/**
 * Reports the plugin skills a sandbox starts without. Throws when the run was asked for one it
 * would not have: the agent would make it up.
 */
export async function checkPluginSkills(
  request: StartJobRequest,
  { ready, leftOut }: { ready: readonly PluginSkill[]; leftOut: readonly PluginSkill[] },
  report: ReportLeftOut | undefined,
): Promise<void> {
  if (leftOut.length) await report?.(request, leftOut)
  const { pluginSkill } = request
  if (pluginSkill && !ready.some(s => s.name === pluginSkill))
    throw new Error('Plugin skill unavailable')
}
