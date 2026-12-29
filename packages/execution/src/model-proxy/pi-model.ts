import { subscriptionProviderId, type Effort, type SandboxSnapshot } from '@learnn/shared'
import type { ModelRoute } from './api.js'

/** How pi 1.4.0 is told about the one model of a run (its `models.json`). */
export interface PiModel {
  readonly provider: SandboxSnapshot['provider']
  /** Appended to the address of the container's relay. */
  readonly basePath: string
  /** The provider's entry, without address and key: the launcher adds them. */
  readonly config: object
  readonly effort?: Effort | undefined
}

/** What the gate refuses. On the provider, so that it also covers a model pi does not know yet. */
const anthropic = {
  compat: {
    allowedFallbackModels: [],
    supportsMidConvoToolChanges: false,
    supportsMidConvoEffort: false,
  },
}

/** Without a route: the configured Anthropic model. */
export function piModel(route?: ModelRoute | SandboxSnapshot, inputLimit?: number): PiModel {
  if (!route || route.provider === 'anthropic')
    return { provider: 'anthropic', basePath: '', config: anthropic, effort: route?.effort }
  const { provider, model: id, effort } = route
  if (provider === subscriptionProviderId)
    return { provider, basePath: '', config: { api: 'anthropic-messages', models: [{ id }] } }
  const model = {
    id,
    contextWindow: inputLimit,
    // `off: null`: pi never sends an effort of its own.
    ...(effort && { reasoning: true, thinkingLevelMap: { off: null } }),
  }
  return {
    provider,
    basePath: '/v1',
    config: { api: 'openai-responses', models: [model] },
    effort,
  }
}
