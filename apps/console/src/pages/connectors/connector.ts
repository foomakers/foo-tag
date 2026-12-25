import type { KeyView } from '../keys'

export interface Tool {
  name: string
  read: boolean
  enabled: boolean
}

export interface Connector {
  id: string
  /** From the catalog, which types its tools; the admin types a custom server's. */
  preset: boolean
  url?: string
  key: KeyView
  on: boolean
  status: 'available' | 'revoked' | 'unavailable'
  tools: Tool[]
  channels: string[]
}

const NAMES: Record<string, string> = {
  linear: 'Linear',
  github: 'GitHub',
  notion: 'Notion',
  posthog: 'PostHog',
  stripe: 'Stripe',
}
export const connectorName = ({ id }: Pick<Connector, 'id'>) => NAMES[id] ?? id

/** What the card says and offers; a switched-off Connector is off whatever its key. */
export function stateOf({ key, on, status }: Connector) {
  if (!key) return { label: 'spento', action: 'Attiva' } as const
  if (!on) return { label: 'spento', action: 'Configura' } as const
  if (status === 'revoked')
    return { label: 'chiave scaduta', variant: 'primary', action: 'Aggiorna chiave' } as const
  if (status === 'unavailable') return { label: 'non disponibile', action: 'Configura' } as const
  return { label: 'attivo', variant: 'secondary', action: 'Configura' } as const
}

export function summary({ key, tools }: Connector): string {
  if (!key) return 'Dal catalogo'
  const enabled = tools.filter(t => t.enabled)
  const writes = enabled.filter(t => !t.read).length
  return `${enabled.length} tool · ${
    writes ? `${writes} di scrittura ${writes === 1 ? 'abilitato' : 'abilitati'}` : 'sola lettura'
  }`
}
