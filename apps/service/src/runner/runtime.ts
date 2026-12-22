import type { SkillExecutor } from '@learnn/session'
import type { SkillRuntime } from '../skills.js'
import { unavailableSkills } from '../lambda/runtime.js'

/**
 * Worker runtime per channel: docker-pi hands the run to the runner (the catalogue and
 * publication stay the binding's own); any other provider keeps the unavailable path (#140).
 */
export const handoffRuntime =
  (isDockerPi: (channelId: string) => boolean, handoff: SkillExecutor) =>
  (channelId: string, base: SkillRuntime): SkillRuntime =>
    isDockerPi(channelId) ? { ...base, executor: handoff } : unavailableSkills
