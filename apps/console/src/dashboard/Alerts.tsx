import { providerName, usd, when } from './format'
import type { AlertItem, Read } from './model'
import { Blank, Items, Section, TwoLines, unavailable } from './parts'

const LIMITS = {
  run: 'Limite di budget per run raggiunto',
  job: 'Limite di budget per job raggiunto',
  day: 'Limite di budget del giorno raggiunto',
  model: 'Il modello non ha una tariffa valida',
}

function describe(alert: AlertItem): { title: string; detail: string } {
  const where = 'channelId' in alert ? ` · ${alert.channelId}` : ''
  switch (alert.kind) {
    case 'cap':
      return alert.reached
        ? {
            title: `${providerName(alert.provider)} · tetto raggiunto`,
            detail: 'Le richieste sono rifiutate fino al mese prossimo',
          }
        : {
            title: `${providerName(alert.provider)} · soglia dell'80%`,
            detail: `Avviso registrato a ${usd(alert.spentUsd)} su ${usd(alert.capUsd)}`,
          }
    case 'connector':
      return {
        // The gateway stores its Connectors as `mcp:<id>`.
        title: `${alert.connector.replace(/^mcp:/, '')} non disponibile`,
        detail:
          alert.reason === 'revoked' ? 'La chiave è stata revocata' : 'Il servizio non risponde',
      }
    case 'blocked':
      return { title: where ? `Run bloccato${where}` : 'Run bloccati', detail: LIMITS[alert.limit] }
    case 'operation':
      return {
        title: `Scrittura ${alert.state === 'failed' ? 'non riuscita' : 'da controllare'}${where}`,
        detail: `${alert.type}, ${when(alert.at)}`,
      }
  }
}

function List({ alerts }: { alerts: Read<AlertItem[]> }) {
  if (!alerts.available) return unavailable
  if (!alerts.value.length) return <Blank title='Nessun avviso' />
  return (
    <Items>
      {alerts.value.map((alert, i) => (
        <TwoLines key={i} {...describe(alert)} />
      ))}
    </Items>
  )
}

export function Alerts({ alerts }: { alerts: Read<AlertItem[]> }) {
  return (
    <Section title='Avvisi'>
      <List alerts={alerts} />
    </Section>
  )
}
