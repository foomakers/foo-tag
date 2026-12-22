import type { SkillExecutor } from '@learnn/session'
import type { SkillRuntime } from '../skills.js'

/**
 * Worker runtime per channel: docker-pi hands the run to the runner (the catalogue and
 * publication stay the binding's own); any other provider keeps its in-Lambda runtime (#140).
 */
export const handoffRuntime =
  (isDockerPi: (channelId: string) => boolean, handoff: SkillExecutor) =>
  (channelId: string, base: SkillRuntime): SkillRuntime =>
    isDockerPi(channelId) ? { ...base, executor: handoff } : base
