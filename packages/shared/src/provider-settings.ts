import { z } from 'zod'
import { keyHintSchema, newKeySchema, secretRefSchema } from './storage/secrets.js'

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

/** What the console saved about a provider: a reference to its key, never the key (ADR-018). */
const providerAccessSchema = z
  .strictObject({
    on: z.boolean(),
    keyRef: secretRefSchema.optional(),
    keyHint: keyHintSchema.optional(),
  })
  .refine(a => (a.keyRef === undefined) === (a.keyHint === undefined), {
    message: 'keyRef and keyHint go together',
  })

export const providerSettingsItemSchema = z
  .strictObject({
    models: z.array(modelEntrySchema).min(1),
    defaultModel: z.string().min(1),
    defaultEffort: z.enum(efforts).optional(),
    /** Set once the console saved a provider; the environment seed then leaves the item alone. */
    access: z.partialRecord(z.enum(providerIds), providerAccessSchema).optional(),
  })
  .superRefine((s, ctx) => {
    for (const [id, access] of Object.entries(s.access ?? {}))
      if (access.keyRef && !access.keyRef.startsWith(`provider/${id}:`))
        ctx.addIssue({
          code: 'custom',
          path: ['access', id, 'keyRef'],
          message: 'keyRef of another provider',
        })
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

/** What an admin saves about one provider (#157); the resulting settings are checked as a whole. */
export const providerChangeSchema = z.strictObject({
  id: z.enum(providerIds),
  on: z.boolean(),
  models: z
    .array(
      z.strictObject({
        id: z.string().trim().min(1),
        inputLimit: z.number().optional(),
        effort: z.boolean().optional(),
      }),
    )
    .min(1),
  /** US dollars a month; null is no cap. */
  capUsd: z.number().min(0.01).max(1_000_000_000).nullable(),
  key: newKeySchema.optional(),
})
export type ProviderChange = z.infer<typeof providerChangeSchema>

/** A change to a thread's settings: an absent field is untouched, `undefined` clears it. Strict. */
export const threadSettingsPatchSchema = z.strictObject({
  model: z.string().min(1).optional(),
  effort: z.enum(efforts).optional(),
  connectors: z.array(z.string().min(1)).optional(),
  repo: z.string().optional(),
  environmentId: z.string().min(1).optional(),
})

/** What a Tune save asks for; `null` is the default, which clears the thread's override. Strict. */
export const tuneValuesSchema = z.strictObject({
  model: z.string().nullable(),
  effort: z.enum(efforts).nullable(),
  connectors: z.array(z.string()).nullable(),
  /** Empty is no repository; absent leaves the thread's own. */
  repo: z.string().nullable().optional(),
  environmentId: z.string().nullable().default(null),
})

export type TuneValues = z.infer<typeof tuneValuesSchema>
export type ProviderSettings = z.infer<typeof providerSettingsItemSchema>
export type ModelEntry = ProviderSettings['models'][number]
export type ProviderAccess = z.infer<typeof providerAccessSchema>
export type ProviderId = ModelEntry['provider']
export type Effort = NonNullable<ProviderSettings['defaultEffort']>

/** Settings when none are configured: the single `ANTHROPIC_MODEL`, no effort. */
export function legacyProviderSettings(anthropicModel: string): ProviderSettings {
  return { models: [{ id: anthropicModel, provider: 'anthropic' }], defaultModel: anthropicModel }
}

/** The console saved these settings (the environment never writes `access`). */
export const savedInConsole = (settings: ProviderSettings): boolean => settings.access !== undefined

/** A provider answers when it is switched on and has a key, saved in the console or in the environment. */
export function providerIsOn(
  settings: ProviderSettings,
  id: ProviderId,
  hasEnvironmentKey: (p: ProviderId) => boolean,
): boolean {
  const access = settings.access?.[id]
  return (access?.on ?? true) && (access?.keyRef !== undefined || hasEnvironmentKey(id))
}

/** Ids of the listed models whose provider is on, in settings order. */
export function allowedModels(
  settings: ProviderSettings,
  isOn: (p: ProviderId) => boolean,
): string[] {
  return settings.models.filter(m => isOn(m.provider)).map(m => m.id)
}
