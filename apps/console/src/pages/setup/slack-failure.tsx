import type { ReactNode } from 'react'
import type { Refusal } from '../useSettings'

interface Failure {
  /** The field at fault, with the reason said there. */
  field?: 'botToken' | 'signingSecret'
  reason?: string
  title: string
  text: ReactNode
}

const FAILURES: Record<string, Failure> = {
  token_refused: {
    field: 'botToken',
    reason: 'Slack ha rifiutato il token.',
    title: 'Token rifiutato',
    text: 'Slack ha rifiutato il token. Installa l’app nel workspace e copialo di nuovo.',
  },
  slack_unreachable: {
    field: 'botToken',
    reason: 'Token non verificato.',
    title: 'Slack non risponde',
    text: 'Il token non è stato verificato. Riprova tra poco.',
  },
  botToken: {
    field: 'botToken',
    reason: 'Questo non è un bot token.',
    title: 'Token non valido',
    text: 'Quello incollato non è un bot token: deve iniziare con xoxb-.',
  },
  signingSecret: {
    field: 'signingSecret',
    reason: 'Questo non è un signing secret.',
    title: 'Signing Secret non valido',
    text: 'Quello incollato non è un signing secret: copialo da Basic Information, App Credentials.',
  },
}

const list = new Intl.ListFormat('it')

function missingScopes(scopes: string[]): Failure {
  const one = scopes.length === 1
  return {
    field: 'botToken',
    reason: `Permessi insufficienti: ${scopes.join(', ')}.`,
    title: one ? 'Manca un permesso' : 'Mancano dei permessi',
    text: (
      <>
        Il bot token non ha{' '}
        {list
          .formatToParts(scopes)
          .map(({ type, value }) => (type === 'element' ? <b key={value}>{value}</b> : value))}
        . {one ? 'Aggiungilo' : 'Aggiungili'} nell’app, reinstallala e incolla il nuovo token.
      </>
    ),
  }
}

export function failureOf({ error, field, scopes }: Refusal): Failure {
  if (error === 'missing_scope' && scopes) return missingScopes(scopes)
  return (
    FAILURES[(error === 'invalid' ? field : error) ?? ''] ?? {
      title: 'Salvataggio non riuscito',
      text: 'Riprova tra poco.',
    }
  )
}
