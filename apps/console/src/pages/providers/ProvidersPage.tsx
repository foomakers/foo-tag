import { Badge, Button, Card, Table } from '@learnn/brand'
import { useState } from 'react'
import { masked, NEW_KEY } from '../keys'
import { SettingsPage } from '../SettingsPage'
import { useSettings, type PageProps } from '../useSettings'
import { providerName, type Provider, type Subscription } from './provider'
import { ProviderForm } from './ProviderForm'
import { SubscriptionForm } from './SubscriptionForm'

interface Providers {
  defaultModel: string
  providers: Provider[]
  subscriptions: string[]
  /** Omitted when this deployment cannot manage subscriptions. */
  subscription?: Subscription
}

type Editing = { title: string; choices: Provider[] } | { subscription: Subscription }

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

const status = (on: boolean) =>
  on ? <Badge variant='secondary'>attivo</Badge> : <Badge>spento</Badge>

const editButton = (id: string, edit: () => void) => (
  <Button variant='ghost' aria-label={`Modifica: ${providerName(id)}`} onClick={edit}>
    Modifica
  </Button>
)

const row = (provider: Provider, edit: () => void) => [
  providerName(provider.id),
  `Chiave ${masked(provider.key)}`,
  provider.models.map(m => m.id).join(', ') || '—',
  provider.capUsd === null ? '—' : usd.format(provider.capUsd),
  status(provider.on),
  editButton(provider.id, edit),
]

function subscriptionRow(
  id: string,
  view: Subscription | undefined,
  edit: (item: Editing) => void,
) {
  const subscription = view?.id === id ? view : undefined
  return [
    providerName(id),
    `Abbonamento (ambiente)${subscription?.key ? ` ${masked(subscription.key)}` : ''}`,
    subscription?.models.join(', ') || '—',
    '—',
    subscription ? status(subscription.on) : <Badge>non disponibile</Badge>,
    subscription ? editButton(id, () => edit({ subscription })) : '',
  ]
}

function ProviderList(props: Providers & { edit: (item: Editing) => void }) {
  const { providers, subscriptions, subscription, defaultModel, edit } = props
  return (
    <>
      <Table
        label='Provider'
        head={['Provider', 'Accesso', 'Modelli ammessi', 'Tetto mensile', 'Stato', 'Azioni']}
        rows={[
          ...providers
            .filter(p => p.key)
            .map(p => row(p, () => edit({ title: providerName(p.id), choices: [p] }))),
          ...subscriptions.map(id => subscriptionRow(id, subscription, edit)),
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
  const [editing, setEditing] = useState<Editing>()
  const [notice, setNotice] = useState<string>()

  const open = (item: Editing) => {
    setNotice(undefined)
    setEditing(item)
  }
  const submit = async (change: object) => {
    const subscription = editing && 'subscription' in editing
    const result = await save(change, subscription ? '/api/subscriptions' : undefined)
    if (result.ok) {
      setNotice(subscription ? 'Abbonamento salvato.' : savedText(change, result.defaultModel))
      setEditing(undefined)
    }
    return result
  }
  const form = { sending, save: submit, close: () => setEditing(undefined) }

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
          <Button onClick={() => open({ title: 'Aggiungi provider', choices: missing })}>
            + Aggiungi provider
          </Button>
        )
      }}>
      {settings => (
        <Card className='mt-6 flex flex-col gap-4'>
          <h2 className='text-lg font-semibold'>Provider</h2>
          <ProviderList {...settings} edit={open} />
          {editing &&
            ('subscription' in editing ? (
              <SubscriptionForm {...editing} {...form} />
            ) : (
              <ProviderForm {...editing} {...form} />
            ))}
        </Card>
      )}
    </SettingsPage>
  )
}
