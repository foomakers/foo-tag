import { Callout, Dialog, Switch, TextField } from '@learnn/brand'
import { useState } from 'react'
import { FAILED, keyError } from '../keys'
import { KeyField, SettingsForm } from '../SettingsForm'
import type { Refusal, SaveResult } from '../useSettings'
import { providerName, subscriptionRefusal, type Subscription } from './provider'

interface SubscriptionFormProps {
  subscription: Subscription
  sending: boolean
  save: (change: object) => Promise<SaveResult>
  close: () => void
}

export function SubscriptionForm({ subscription, sending, save, close }: SubscriptionFormProps) {
  const [on, setOn] = useState(subscription.on)
  const [key, setKey] = useState('')
  const [ids, setIds] = useState(subscription.models.join(', '))
  const [refusal, setRefusal] = useState<Refusal>()
  const wrongKey =
    refusal && (subscriptionRefusal(refusal.error) ?? keyError(refusal, subscription.key))
  const wrongModels =
    refusal?.field === 'models'
      ? 'Inserisci almeno un ID, senza ripetizioni o valori vuoti.'
      : undefined

  const submit = async () => {
    const models = ids.split(',').map(id => id.trim())
    if (models.includes('') || new Set(models).size !== models.length)
      return setRefusal({ error: 'invalid', field: 'models' })
    const result = await save({ id: subscription.id, on, models, ...(key && { key }) })
    if (!result.ok) setRefusal(result.refusal)
  }

  return (
    <Dialog
      title={providerName(subscription.id)}
      closeLabel='Chiudi'
      error={refusal && !wrongKey && !wrongModels ? FAILED : undefined}
      onClose={close}>
      <SettingsForm sending={sending} submit={submit}>
        <TextField
          label='Modelli ammessi'
          hint='Separa gli ID con una virgola.'
          error={wrongModels}
          value={ids}
          onChange={setIds}
        />
        <Callout>
          Abbonamento solo per ambienti pi. Nessun tetto o costo a consumo. Escluso dalla chat.
        </Callout>
        <KeyField
          label='Credenziale'
          current={subscription.key}
          error={wrongKey}
          value={key}
          onChange={setKey}
        />
        <Switch label='Attivo' checked={on} onChange={setOn} />
      </SettingsForm>
    </Dialog>
  )
}
