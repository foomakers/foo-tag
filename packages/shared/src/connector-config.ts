import { z } from 'zod'

/** Catalog presets a definition can name instead of a URL (their endpoints live in the gateway). */
export const CONNECTOR_PRESETS = ['linear', 'github', 'notion', 'posthog', 'stripe'] as const

const toolName = z.string().regex(/^[A-Za-z0-9_-]{1,90}$/)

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

/** Write tools of each catalog preset (the admin enables them one by one). */
export const PRESET_WRITE_TOOLS: Record<
  (typeof CONNECTOR_PRESETS)[number],
  readonly ConnectorWriteTool[]
> = { linear: [], github: [], notion: [], posthog: [], stripe: [] }

const writeProblems = (w: ConnectorWriteTool, reads: readonly string[]): string[] => [
  ...(reads.includes(w.name) ? [`tool "${w.name}" is listed as both read and write`] : []),
  ...(w.lookup && !reads.includes(w.lookup.tool)
    ? [`lookup "${w.lookup.tool}" of "${w.name}" is not a read tool`]
    : []),
  ...(w.lookup && !JSON.stringify(w.lookup.args).includes('"{ref}"')
    ? [`lookup of "${w.name}" lacks "{ref}" in its args`]
    : []),
]

/**
 * A Connector (MCP server) definition. Non-secret: `keyRef` names an environment variable,
 * and `strict` rejects any field that could carry a key.
 */
export const connectorDefinitionSchema = z
  .strictObject({
    id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/),
    preset: z.enum(CONNECTOR_PRESETS).optional(),
    url: z.string().refine(isPlainHttps).optional(),
    keyRef: z.string().regex(/^[A-Z][A-Z0-9_]*$/),
    readTools: z.array(toolName).optional(),
    allowTools: z.array(toolName).optional(),
    writeTools: z.array(writeToolSchema).optional(),
    enabledWrites: z.array(toolName).optional(),
  })
  .refine(
    d =>
      d.preset !== undefined
        ? d.url === undefined && d.readTools === undefined
        : d.url !== undefined && d.readTools !== undefined && d.readTools.length > 0,
    { message: 'a Connector is a preset, or a url with a non-empty readTools list' },
  )
  .superRefine((d, ctx) => {
    const writes = writeToolsOf(d)
    const problems = [
      ...(d.preset && d.writeTools ? ['a preset cannot declare writeTools: its catalog does'] : []),
      ...writes.flatMap(w => writeProblems(w, d.readTools ?? [])),
      ...(d.enabledWrites ?? [])
        .filter(e => !writes.some(w => w.name === e))
        .map(e => `enabled write "${e}" is not in the write list`),
    ]
    for (const message of problems) ctx.addIssue({ code: 'custom', message })
  })
export type ConnectorDefinition = z.infer<typeof connectorDefinitionSchema>

/** The write tools a definition offers: its preset's catalog, or its own list. */
export const writeToolsOf = (
  d: Pick<ConnectorDefinition, 'preset' | 'writeTools'>,
): readonly ConnectorWriteTool[] => (d.preset ? PRESET_WRITE_TOOLS[d.preset] : (d.writeTools ?? []))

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
