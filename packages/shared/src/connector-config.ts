import { z } from 'zod'
import { PRESET_WRITE_TOOLS, type CatalogWriteTool } from './connector-writes.js'
import { isSecretRef, keyHintSchema, newKeySchema, secretRefSchema } from './storage/secrets.js'

/** Catalog presets a definition can name instead of a URL (their endpoints live in the gateway). */
export const CONNECTOR_PRESETS = ['linear', 'github', 'notion', 'posthog', 'stripe'] as const

const toolName = z.string().regex(/^[A-Za-z0-9_-]{1,90}$/)

const connectorId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/)

const isPlainHttps = (value: string): boolean => {
  const url = URL.parse(value)
  return (
    url !== null &&
    url.protocol === 'https:' &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash
  )
}

const writeToolSchema = z.strictObject({
  name: toolName,
  idempotent: z.boolean().optional(),
  /** Read tool that finds an earlier write; `"{ref}"` in `args` is where the operator's reference goes. */
  lookup: z.strictObject({ tool: toolName, args: z.json() }).optional(),
})
export type ConnectorWriteTool = z.infer<typeof writeToolSchema>

export { PRESET_WRITE_TOOLS, type CatalogWriteTool }

const writeProblems = (w: ConnectorWriteTool, reads: readonly string[]): string[] => [
  ...(reads.includes(w.name) ? [`tool "${w.name}" is listed as both read and write`] : []),
  ...(w.lookup && !reads.includes(w.lookup.tool)
    ? [`lookup "${w.lookup.tool}" of "${w.name}" is not a read tool`]
    : []),
  ...(w.lookup && !JSON.stringify(w.lookup.args).includes('"{ref}"')
    ? [`lookup of "${w.name}" lacks "{ref}" in its args`]
    : []),
]

const keyProblems = (d: { id: string; keyRef: string; keyHint?: string | undefined }): string[] => [
  ...(isSecretRef(d.keyRef) === (d.keyHint === undefined)
    ? ['a keyHint goes with a key saved in the console']
    : []),
  ...(isSecretRef(d.keyRef) && !d.keyRef.startsWith(`connector/${d.id}:`)
    ? ['keyRef of another Connector']
    : []),
]

/**
 * A Connector (MCP server) definition. Non-secret: `keyRef` names an environment variable or a
 * key saved in the console, and `strict` rejects any field that could carry a key.
 */
export const connectorDefinitionSchema = z
  .strictObject({
    id: connectorId,
    preset: z.enum(CONNECTOR_PRESETS).optional(),
    url: z.string().refine(isPlainHttps).optional(),
    keyRef: z.union([z.string().regex(/^[A-Z][A-Z0-9_]*$/), secretRefSchema]),
    keyHint: keyHintSchema.optional(),
    readTools: z.array(toolName).optional(),
    allowTools: z.array(toolName).optional(),
    writeTools: z.array(writeToolSchema).optional(),
    enabledWrites: z.array(toolName).optional(),
    /** Off keeps the tools and channels but offers nothing; absent means on. */
    on: z.boolean().optional(),
    /**
     * Channels the console enabled it for, in place of the channel bindings' `connectors`.
     * Set once the console saved it; the environment seed then leaves the item alone.
     */
    channels: z.array(z.string().min(1)).optional(),
  })
  .refine(
    d =>
      d.preset !== undefined
        ? d.url === undefined && d.readTools === undefined
        : d.url !== undefined &&
          d.readTools !== undefined &&
          // In the console every tool of a new server is a write until the admin marks it read.
          (d.readTools.length > 0 || d.channels !== undefined),
    { message: 'a Connector is a preset, or a url with a non-empty readTools list' },
  )
  .superRefine((d, ctx) => {
    const writes = writeToolsOf(d)
    const problems = [
      ...keyProblems(d),
      ...(d.preset && d.writeTools ? ['a preset cannot declare writeTools: its catalog does'] : []),
      // A preset's read tools live in the connectors catalog, which checks them.
      ...(d.preset ? [] : writes.flatMap(w => writeProblems(w, d.readTools ?? []))),
      ...(d.enabledWrites ?? [])
        .filter(e => !writes.some(w => w.name === e))
        .map(e => `enabled write "${e}" is not in the write list`),
    ]
    for (const message of problems) ctx.addIssue({ code: 'custom', message })
  })
export type ConnectorDefinition = z.infer<typeof connectorDefinitionSchema>

/** What an admin saves about one Connector (#157); `url` only when adding a custom server. */
export const connectorChangeSchema = z.strictObject({
  id: connectorId,
  url: z.string().refine(isPlainHttps).optional(),
  on: z.boolean(),
  /** `read` counts for a custom server only: a catalog knows its own reads and writes. */
  tools: z.array(z.strictObject({ name: toolName, read: z.boolean(), enabled: z.boolean() })),
  channels: z.array(z.string().min(1)),
  key: newKeySchema.optional(),
})
export type ConnectorChange = z.infer<typeof connectorChangeSchema>
export type ConnectorToolChoice = ConnectorChange['tools'][number]

export const isToolName = (name: string): boolean => toolName.safeParse(name).success

/** The write tools a definition offers: its preset's catalog, or its own list. */
export const writeToolsOf = (
  d: Pick<ConnectorDefinition, 'preset' | 'writeTools'>,
): readonly CatalogWriteTool[] => (d.preset ? PRESET_WRITE_TOOLS[d.preset] : (d.writeTools ?? []))

/** Tools a channel may call: the read list narrowed by the allow list, plus the writes the admin enabled. */
export const operationList = (
  readTools: readonly string[],
  allowTools: readonly string[] | undefined,
  writeTools: readonly Pick<ConnectorWriteTool, 'name'>[] = [],
  enabledWrites: readonly string[] = [],
): string[] => [
  ...(allowTools ? readTools.filter(t => allowTools.includes(t)) : readTools),
  ...writeTools.map(w => w.name).filter(n => enabledWrites.includes(n)),
]
