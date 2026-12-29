import { z } from 'zod'

const label = '[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?'
/** A name of two labels or more, or `*.` and one; a numeric last label would be an IP address. */
const domainSchema = z
  .string()
  .trim()
  .toLowerCase()
  .max(253)
  .regex(new RegExp(`^(\\*\\.)?(${label}\\.)+(?!\\d+$)${label}$`))

/** What a sandbox may reach. Domains exist only with an allowlist. */
export const networkSchema = z.discriminatedUnion('level', [
  z.strictObject({ level: z.literal('none') }),
  z.strictObject({ level: z.literal('allowlist'), domains: z.array(domainSchema).min(1).max(50) }),
  z.strictObject({ level: z.literal('open') }),
])
export type NetworkRules = z.infer<typeof networkSchema>
