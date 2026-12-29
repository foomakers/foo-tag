import { channelName } from '../../channels/channel'
import type { Notice } from '../../page'
import { repositoryNotice } from '../../repository'

export interface Channel {
  id: string
  name?: string
  platform: string
}

/** Channel ids when chosen. */
export type Scope = 'off' | 'all' | string[]

export interface Plugin {
  name: string
  scope: Scope
  skills: { name: string; refused?: string }[]
  errors: { skill: string; reason: string }[]
  unsupported?: 'external-source' | 'no-skills'
}

export interface Marketplace {
  repo: string
  commit: string
  plugins: Plugin[]
}

/** What `GET /api/marketplaces` answers. */
export interface Marketplaces {
  marketplaces: Marketplace[]
  channels: Channel[]
}

/** What moving the pin changes; plugins that go off come first. */
export interface Preview {
  from: string
  commit: string
  added: string[]
  dropped: { plugin: string; on: boolean }[]
  changed: { plugin: string; added: string[]; changed: string[]; dropped: string[] }[]
}

export type Send = (
  method: 'POST' | 'PUT',
  url: string,
  body: object,
) => Promise<{ status: number; body: Record<string, unknown> }>

export const sourceOf = ({ repo }: Pick<Marketplace, 'repo'>) => `github.com/${repo}`
export const short = (commit: string) => commit.slice(0, 7)

/** A channel no longer linked keeps its id. */
export const labelOf = (channels: readonly Channel[], id: string) => {
  const channel = channels.find(c => c.id === id)
  return channel ? channelName({ ...channel, channelId: id }) : id
}

export function summary({ skills, scope }: Plugin, channels: readonly Channel[]): string {
  const count = `${skills.length} skill`
  if (scope === 'off') return count
  if (scope === 'all') return `${count} · tutti i canali`
  return `${count} · ${scope.map(id => labelOf(channels, id)).join(', ')}`
}

export const UNSUPPORTED = {
  'external-source': 'Sorgente fuori dal marketplace: il commit fissato non la copre.',
  'no-skills': 'Nessuna skill da usare.',
}

const REFUSALS: Record<string, string> = {
  invalid: 'Valore non valido: scrivi il repository come owner/nome e il commit per intero.',
  no_app: 'Prima configura la GitHub App in Connectors.',
  unavailable: 'GitHub non risponde. Riprova tra poco.',
  unreadable: 'Repository non leggibile. Controlla il nome e riprova.',
  no_manifest: 'Il repository non ha il file .claude-plugin/marketplace.json.',
  invalid_manifest: 'Il manifest non è valido: .claude-plugin/marketplace.json non è come atteso.',
  too_large: 'Il marketplace è troppo grande: al massimo 90 plugin e 200 skill.',
  unknown_commit: 'Il commit non esiste o non è nel branch di default.',
  already_added: 'Questo marketplace è già nell’elenco.',
  changed_meanwhile: 'Il marketplace è cambiato nel frattempo. Chiudi e riapri il confronto.',
  unknown: 'Il plugin o il marketplace non esiste più.',
  unsupported: 'Questo plugin non può essere attivato.',
  unknown_channel: 'Un canale scelto non è più collegato. Toglilo e riprova.',
  org_admin_required: 'Solo un admin org può cambiare i plugin.',
}

/** Why the server refused; nothing changed. */
export function refusal({ error, ...body }: Record<string, unknown>, repo: string): Notice {
  if (error === 'app_missing') {
    const missing = repositoryNotice({ ...body, error: 'repository_refused', repo })
    if (missing) return missing
  }
  const text = REFUSALS[String(error)] ?? 'Modifica non riuscita. Riprova tra poco.'
  return { ok: false, text }
}
