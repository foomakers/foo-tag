import { z } from 'zod'

export const providerIds = ['anthropic', 'openai', 'openrouter'] as const
export const efforts = ['low', 'medium', 'high'] as const

/**
 * Non-secret provider settings (ADR-010): one schema for the env value and the stored item.
 * Strict, so an `apiKey` can never ride along. Messages never echo input values.
 */
const modelEntrySchema = z
  .strictObject({
    id: z.string().min(1),
    provider: z.enum(providerIds),
    /** Largest prompt the model accepts, in tokens; the budget prices it before each request. */
    inputLimit: z.number().int().positive().optional(),
    /** The model accepts a reasoning effort. */
    effort: z.boolean().optional(),
  })
  .refine(m => m.provider === 'anthropic' || m.inputLimit !== undefined, {
    message: 'inputLimit is required for non-Anthropic models',
    path: ['inputLimit'],
  })

export const providerSettingsItemSchema = z
  .strictObject({
    models: z.array(modelEntrySchema).min(1),
    defaultModel: z.string().min(1),
    defaultEffort: z.enum(efforts).optional(),
  })
  .superRefine((s, ctx) => {
    const seen = new Set<string>()
    s.models.forEach((m, index) => {
      if (seen.has(m.id))
        ctx.addIssue({
          code: 'custom',
          path: ['models', index, 'id'],
          message: 'duplicate model id',
        })
      seen.add(m.id)
    })
    if (!seen.has(s.defaultModel))
      ctx.addIssue({
        code: 'custom',
        path: ['defaultModel'],
        message: 'defaultModel is not in models',
      })
  })

/** A change to a thread's settings: an absent field is untouched, `undefined` clears it. Strict. */
export const threadSettingsPatchSchema = z.strictObject({
  model: z.string().min(1).optional(),
  effort: z.enum(efforts).optional(),
  connectors: z.array(z.string().min(1)).optional(),
  repo: z.string().optional(),
})

/** What a Tune save asks for; `null` is the default, which clears the thread's override. Strict. */
export const tuneValuesSchema = z.strictObject({
  model: z.string().nullable(),
  effort: z.enum(efforts).nullable(),
  connectors: z.array(z.string()).nullable(),
  /** Empty is no repository; absent leaves the thread's own. */
  repo: z.string().nullable().optional(),
})

export type TuneValues = z.infer<typeof tuneValuesSchema>
export type ProviderSettings = z.infer<typeof providerSettingsItemSchema>
export type ModelEntry = ProviderSettings['models'][number]
export type ProviderId = ModelEntry['provider']
export type Effort = NonNullable<ProviderSettings['defaultEffort']>

/** Settings when none are configured: the single `ANTHROPIC_MODEL`, no effort. */
export function legacyProviderSettings(anthropicModel: string): ProviderSettings {
  return { models: [{ id: anthropicModel, provider: 'anthropic' }], defaultModel: anthropicModel }
}

/** Ids of the listed models whose provider is on, in settings order. */
export function allowedModels(
  settings: ProviderSettings,
  isOn: (p: ProviderId) => boolean,
): string[] {
  return settings.models.filter(m => isOn(m.provider)).map(m => m.id)
}

/** The configured models and which providers are on: Anthropic always, the others with a key. */
export function providerAccess(config: {
  anthropic: { model: string }
  providers?: ProviderSettings | undefined
  openai?: unknown
  openrouter?: unknown
}): { settings: ProviderSettings; isOn: (p: ProviderId) => boolean } {
  return {
    settings: config.providers ?? legacyProviderSettings(config.anthropic.model),
    isOn: p => p === 'anthropic' || config[p] !== undefined,
  }
}
