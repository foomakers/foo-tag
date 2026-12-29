import type { Refusal } from './useSettings'

/** What a settings list says about a key: never the key, at most its last 4 characters. */
export type KeyView = { source: 'environment' } | { source: 'console'; hint: string } | null

export const FAILED = 'Salvataggio non riuscito: non è cambiato nulla. Riprova tra poco.'
export const NEW_KEY = 'I worker usano la nuova chiave entro 60 secondi.'

export const masked = (key: KeyView) =>
  key?.source === 'console' ? `••••${key.hint}` : key ? 'dell’ambiente' : ''

export function keyHint(key: KeyView): string {
  return key
    ? `In uso: chiave ${masked(key)}. Lascia vuoto per non cambiarla: si sostituisce, non si rilegge.`
    : 'Dopo il salvataggio non è più leggibile.'
}

/** The message for the key field; undefined when the refusal is about something else. */
export function keyError({ error, field }: Refusal, key: KeyView): string | undefined {
  const kept = key ? ` Resta in uso la chiave ${masked(key)}.` : ' Non è stato salvato nulla.'
  if (error === 'key_required') return 'Serve una chiave.'
  if (error === 'key_refused') return `Il servizio ha rifiutato la chiave.${kept}`
  if (error === 'key_unreachable') return `Il servizio non risponde: chiave non verificata.${kept}`
  return field === 'key' ? 'Questa non è una chiave valida.' : undefined
}
