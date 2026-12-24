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
  })
  .refine(
    d =>
      d.preset !== undefined
        ? d.url === undefined && d.readTools === undefined
        : d.url !== undefined && d.readTools !== undefined && d.readTools.length > 0,
    { message: 'a Connector is a preset, or a url with a non-empty readTools list' },
  )
export type ConnectorDefinition = z.infer<typeof connectorDefinitionSchema>

/** Tools a channel may call: the read list narrowed by the allow list. Allowing a write grants nothing. */
export const operationList = (
  readTools: readonly string[],
  allowTools: readonly string[] | undefined,
): string[] => (allowTools ? readTools.filter(t => allowTools.includes(t)) : [...readTools])
