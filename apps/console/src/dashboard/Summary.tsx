import { Card, Stat } from '@learnn/brand'
import { capitalized, monthName, names, usd } from './format'
import type { AlertItem, Costs, Dashboard, Read } from './model'

function ServiceStat({ state, clients, down }: Dashboard['status']) {
  const operational = state === 'operational'
  const silent = names.format(down.map(name => (name === 'storage' ? "l'archivio" : name)))
  const verb = down.length > 1 ? 'non rispondono' : 'non risponde'
  return (
    <Stat
      label='Servizio'
      value={
        <span
          className={`flex items-center gap-2 ${operational ? 'text-tag-secondary' : 'text-tag-primary'}`}>
          <span aria-hidden='true' className='h-2 w-2 rounded-full bg-current' />
          {operational ? 'Operativo' : 'Degradato'}
        </span>
      }
      detail={operational ? names.format(clients) : `${capitalized(silent)} ${verb}`}
    />
  )
}

function ReadStat<T>(props: {
  label: string
  read: Read<T>
  show: (value: T) => { value: string; detail: string }
}) {
  const { label, read, show } = props
  const shown = read.available ? show(read.value) : { value: 'N/D', detail: 'Non disponibile' }
  return <Stat label={label} {...shown} />
}

function costOf({ month, providers }: Costs) {
  const total = providers.reduce((sum, p) => sum + p.usedUsd, 0)
  return { value: usd(total), detail: capitalized(monthName.format(new Date(month))) }
}

function errorsOf(alerts: AlertItem[]) {
  const errors = alerts.filter(a => a.kind === 'operation')
  const uncertain = errors.filter(e => e.state === 'uncertain').length
  return {
    value: String(errors.length),
    detail: errors.length ? `${uncertain} da controllare` : 'Nessun errore',
  }
}

export function Summary({ status, work, costs, alerts }: Dashboard) {
  const scope = work.scope === 'all' ? "Tutta l'organizzazione" : 'Con tuoi interventi'
  return (
    <Card>
      <dl className='-mx-6 grid grid-cols-2 gap-y-6 divide-tag-border lg:grid-cols-4 lg:divide-x'>
        <ServiceStat {...status} />
        <ReadStat
          label='Thread attivi'
          read={work.threads}
          show={threads => ({ value: String(threads.length), detail: scope })}
        />
        <ReadStat label='Costo del mese' read={costs} show={costOf} />
        <ReadStat label='Errori 24 ore' read={alerts} show={errorsOf} />
      </dl>
    </Card>
  )
}
