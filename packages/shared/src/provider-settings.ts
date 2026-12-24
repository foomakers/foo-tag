import { z } from 'zod'
import { keyHintSchema, secretRefSchema } from './storage/secrets.js'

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

/** A change to a thread's settings: an absent field is untouched, `undefined` clears it. Strict. */
export const threadSettingsPatchSchema = z.strictObject({
  model: z.string().min(1).optional(),
  effort: z.enum(efforts).optional(),
})

export type ProviderSettings = z.infer<typeof providerSettingsItemSchema>
export type ModelEntry = ProviderSettings['models'][number]
export type ProviderAccess = z.infer<typeof providerAccessSchema>
export type ProviderId = ModelEntry['provider']
export type Effort = NonNullable<ProviderSettings['defaultEffort']>

/** Settings when none are configured: the single `ANTHROPIC_MODEL`, no effort. */
export function legacyProviderSettings(anthropicModel: string): ProviderSettings {
  return { models: [{ id: anthropicModel, provider: 'anthropic' }], defaultModel: anthropicModel }
}
