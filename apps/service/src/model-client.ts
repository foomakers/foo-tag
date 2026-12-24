import {
  OpenAiCompatibleClient,
  RealAnthropicClient,
  type Budget,
  type ModelClient,
} from '@learnn/session'
import type { AppConfig, Effort, ModelEntry } from '@learnn/shared'

/** Builds the adapter for the chosen model's provider. */
export function modelClientFor(
  config: Pick<AppConfig, 'anthropic' | 'openai' | 'openrouter'>,
  choice: { model: ModelEntry; effort?: Effort },
  budget: Budget,
  run: { runId: string; jobId: string },
): ModelClient {
  const { model, effort } = choice
  if (model.provider === 'anthropic') {
    return new RealAnthropicClient(config.anthropic.apiKey, { id: model.id, effort }, budget, run)
  }
  const apiKey = config[model.provider]?.apiKey ?? ''
  return new OpenAiCompatibleClient(
    { id: model.provider, apiKey },
    { id: model.id, inputLimit: model.inputLimit, supportsEffort: model.effort, effort },
    budget,
    run,
  )
}
