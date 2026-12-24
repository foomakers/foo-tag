import { Badge, Button, Card, Table } from '@learnn/brand'
import { useState } from 'react'
import { masked, NEW_KEY } from '../keys'
import { SettingsPage } from '../SettingsPage'
import { useSettings, type PageProps } from '../useSettings'
import { providerName, type Provider } from './provider'
import { ProviderForm } from './ProviderForm'

interface Providers {
  defaultModel: string
  providers: Provider[]
  /** Used through an environment: shown, not managed here. */
  subscriptions: string[]
}

const usd = new Intl.NumberFormat('it-IT', {
  style: 'currency',
  currency: 'USD',
  currencyDisplay: 'code',
  minimumFractionDigits: 0,
})

function savedText(change: object, defaultModel?: string): string {
  return [
    'Provider salvato. Vale dalla prossima richiesta.',
    ...('key' in change ? [NEW_KEY] : []),
    ...(defaultModel ? [`Il modello predefinito ora è ${defaultModel}.`] : []),
  ].join(' ')
}

const row = (provider: Provider, edit: () => void) => [
  providerName(provider.id),
  `Chiave ${masked(provider.key)}`,
  provider.models.map(m => m.id).join(', ') || '—',
  provider.capUsd === null ? '—' : usd.format(provider.capUsd),
  provider.on ? <Badge variant='secondary'>attivo</Badge> : <Badge>spento</Badge>,
  <Button variant='ghost' aria-label={`Modifica: ${providerName(provider.id)}`} onClick={edit}>
    Modifica
  </Button>,
]

const subscriptionRow = (id: string) => [
  providerName(id),
  'Abbonamento (ambiente)',
  'Modelli aperti',
  '—',
  <Badge>negli ambienti</Badge>,
  '',
]

function ProviderList(props: Providers & { edit: (provider: Provider) => void }) {
  const { providers, subscriptions, defaultModel, edit } = props
  return (
    <>
      <Table
        label='Provider'
        head={['Provider', 'Accesso', 'Modelli ammessi', 'Tetto mensile', 'Stato', 'Azioni']}
        rows={[
          ...providers.filter(p => p.key).map(p => row(p, () => edit(p))),
          ...subscriptions.map(subscriptionRow),
        ]}
      />
      <p className='text-sm text-tag-muted'>
        Le chiavi si possono sostituire, mai rileggere. Modello predefinito: {defaultModel}.
      </p>
    </>
  )
}

export function ProvidersPage(props: PageProps) {
  const { state, sending, save } = useSettings<Providers>('/api/providers', props)
  const [editing, setEditing] = useState<{ title: string; choices: Provider[] }>()
  const [notice, setNotice] = useState<string>()

  const open = (title: string, choices: Provider[]) => {
    setNotice(undefined)
    setEditing({ title, choices })
  }
  const submit = async (change: object) => {
    const result = await save(change)
    if (result.ok) {
      setNotice(savedText(change, result.defaultModel))
      setEditing(undefined)
    }
    return result
  }

  return (
    <SettingsPage
      title='Provider AI'
      subtitle='Chiavi, modelli ammessi e tetti di spesa'
      state={state}
      notice={notice}
      action={({ providers }) => {
        const missing = providers.filter(p => !p.key)
        if (!missing.length) return null
        return (
          <Button onClick={() => open('Aggiungi provider', missing)}>+ Aggiungi provider</Button>
        )
      }}>
      {settings => (
        <Card className='mt-6 flex flex-col gap-4'>
          <h2 className='text-lg font-semibold'>Provider</h2>
          <ProviderList {...settings} edit={p => open(providerName(p.id), [p])} />
          {editing && (
            <ProviderForm
              {...editing}
              sending={sending}
              save={submit}
              close={() => setEditing(undefined)}
            />
          )}
        </Card>
      )}
    </SettingsPage>
  )
}
