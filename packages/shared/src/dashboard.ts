import { z } from 'zod'
import { isTelegramChat } from './config.js'
import { sandboxProviderSchema } from './sandbox-config.js'

const readable = <T extends z.ZodType>(value: T) =>
  z.discriminatedUnion('available', [
    z.strictObject({ available: z.literal(true), value }),
    z.strictObject({ available: z.literal(false) }),
  ])

const threadSchema = z.strictObject({
  channelId: z.string(),
  threadTs: z.string(),
  platform: z.enum(['Slack', 'Telegram']),
  /** Absent, like `sandbox`, when the channel has no repository. */
  repo: z.string().optional(),
  sandbox: sandboxProviderSchema.optional(),
  state: z.enum(['running', 'queued', 'blocked']),
  /** Absent when unknown: Telegram ids are not times. */
  lastActivityAt: z.iso.datetime().optional(),
})

/** Absent when the alert belongs to no known thread. */
const inThread = { channelId: z.string().optional(), threadTs: z.string().optional() }

const alertSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('cap'),
    provider: z.string(),
    reached: z.boolean(),
    /** Amounts of the 80% alert; absent when none was recorded. */
    spentUsd: z.number().optional(),
    capUsd: z.number().optional(),
  }),
  z.strictObject({
    kind: z.literal('connector'),
    connector: z.string(),
    reason: z.enum(['revoked', 'transient-timeout']).optional(),
  }),
  z.strictObject({
    kind: z.literal('blocked'),
    limit: z.enum(['run', 'job', 'day', 'model']),
    ...inThread,
  }),
  z.strictObject({
    kind: z.literal('operation'),
    type: z.string(),
    state: z.enum(['failed', 'uncertain']),
    at: z.iso.datetime(),
    ...inThread,
  }),
])

/** What the console dashboard receives. Strict: a field not listed here never leaves the API. */
export const dashboardSchema = z.strictObject({
  status: z.strictObject({
    state: z.enum(['operational', 'degraded']),
    /** The configured chat clients. */
    clients: z.array(z.string()),
    /** Clients that did not answer, and `storage` when a read failed. */
    down: z.array(z.string()),
  }),
  work: z.strictObject({
    scope: z.enum(['all', 'own', 'unlinked']),
    threads: readable(z.array(threadSchema)),
  }),
  costs: readable(
    z.strictObject({
      /** YYYY-MM, Europe/Rome. */
      month: z.string(),
      providers: z.array(
        z.strictObject({
          provider: z.string(),
          usedUsd: z.number(),
          capUsd: z.number().optional(),
        }),
      ),
    }),
  ),
  alerts: readable(z.array(alertSchema)),
})

export type Dashboard = z.infer<typeof dashboardSchema>
export type DashboardThread = z.infer<typeof threadSchema>
export type DashboardAlert = z.infer<typeof alertSchema>

export const channelPlatform = (channelId: string): DashboardThread['platform'] =>
  isTelegramChat(channelId) ? 'Telegram' : 'Slack'
