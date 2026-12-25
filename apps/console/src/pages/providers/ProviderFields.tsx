import { Button, Checkbox, Select, Switch, TextField } from '@learnn/brand'
import { useState } from 'react'
import { FAILED, keyError } from '../keys'
import { KeyField } from '../SettingsForm'
import type { Refusal, SaveResult } from '../useSettings'
import { providerName, type Model, type Provider } from './provider'

interface Draft {
  id: string
  inputLimit: string
  effort: boolean
}

const EMPTY: Draft = { id: '', inputLimit: '', effort: false }
const draftOf = ({ id, inputLimit, effort }: Model): Draft => ({
  id,
  inputLimit: inputLimit === undefined ? '' : String(inputLimit),
  effort: effort === true,
})
const modelOf = ({ id, inputLimit, effort }: Draft): Model => ({
  id,
  ...(inputLimit.trim() && { inputLimit: Number(inputLimit) }),
  ...(effort && { effort }),
})

/** Null is no cap, undefined is not an amount: `1.500` could be either 1.5 or 1500. */
function parseCap(text: string): number | null | undefined {
  if (!text.trim()) return null
  const amount = /^\d{1,9}([.,]\d{1,2})?$/.test(text.trim()) ? Number(text.replace(',', '.')) : 0
  return amount > 0 ? amount : undefined
}

interface ModelsProps {
  provider: string
  models: Draft[]
  change: (models: Draft[]) => void
  first: boolean
}

function Models({ provider, models, change, first }: ModelsProps) {
  const set = (at: number, over: Partial<Draft>) =>
    change(models.map((m, i) => (i === at ? { ...m, ...over } : m)))
  return (
    <fieldset className='flex flex-col gap-4'>
      <legend className='text-sm font-semibold'>Modelli ammessi</legend>
      {models.map((model, i) => (
        <div key={i} className='flex flex-col gap-2 rounded-lg border border-tag-border p-3'>
          <TextField label={`Modello ${i + 1}`} value={model.id} onChange={id => set(i, { id })} />
          {provider !== 'anthropic' && (
            <TextField
              label={`Contesto massimo del modello ${i + 1} (token)`}
              inputMode='numeric'
              value={model.inputLimit}
              onChange={inputLimit => set(i, { inputLimit })}
            />
          )}
          <div className='flex items-center justify-between gap-2'>
            <Checkbox
              label={`Il modello ${i + 1} accetta l’effort`}
              checked={model.effort}
              onChange={effort => set(i, { effort })}
            />
            {(!first || models.length > 1) && (
              <Button
                variant='ghost'
                aria-label={`Rimuovi modello ${i + 1}`}
                onClick={() => change(models.filter((_, at) => at !== i))}>
                Rimuovi
              </Button>
            )}
          </div>
        </div>
      ))}
      <Button
        variant='ghost'
        className={first ? 'self-start' : ''}
        onClick={() => change([...models, EMPTY])}>
        Aggiungi modello
      </Button>
      <p className='text-sm text-tag-muted'>
        Un modello nuovo risponde solo dopo che l’operatore ne ha impostato il prezzo.
      </p>
    </fieldset>
  )
}

function otherError({ error, field }: Refusal): string {
  if (error === 'invalid' && field === 'models')
    return 'Controlla i modelli: ne serve almeno uno, ciascuno una volta sola e, fuori da Anthropic, con il suo contesto massimo.'
  return FAILED
}

const messages = (refusal: Refusal | undefined, provider: Provider) => {
  const key = refusal && keyError(refusal, provider.key)
  const cap = refusal?.field === 'capUsd' ? 'Scrivi un importo come 150 o 99,50.' : undefined
  return { key, cap, other: refusal && !key && !cap ? otherError(refusal) : undefined }
}

export interface ProviderDraftProps {
  /** The one to edit, or those that can be added. */
  choices: Provider[]
  save: (change: object) => Promise<SaveResult>
}

export function useProviderDraft({ choices, save }: ProviderDraftProps) {
  const [id, setId] = useState(choices[0]?.id ?? '')
  const provider = choices.find(p => p.id === id) as Provider
  const [on, setOn] = useState(provider.on || !provider.key)
  const [key, setKey] = useState('')
  const [models, setModels] = useState(
    provider.key && provider.models.length ? provider.models.map(draftOf) : [EMPTY],
  )
  const [cap, setCap] = useState(provider.capUsd === null ? '' : String(provider.capUsd))
  const [refusal, setRefusal] = useState<Refusal>()
  const error = messages(refusal, provider)

  const submit = async () => {
    const capUsd = parseCap(cap)
    if (capUsd === undefined) return setRefusal({ error: 'invalid', field: 'capUsd' })
    const change = { id, on, models: models.map(modelOf), capUsd, ...(key && { key }) }
    const result = await save(change)
    if (!result.ok) setRefusal(result.refusal)
  }

  const values = { id, on, key, models, cap }
  return { choices, provider, values, setId, setOn, setKey, setModels, setCap, error, submit }
}

interface ProviderFieldsProps {
  draft: ReturnType<typeof useProviderDraft>
  /** The first provider, in the guided setup: always on, with at least one model. */
  first?: boolean
}

export function ProviderFields({ draft, first = false }: ProviderFieldsProps) {
  const { choices, provider, values, error } = draft
  return (
    <>
      {(first || !provider.key) && (
        <Select
          label='Provider'
          options={choices.map(p => ({ value: p.id, label: providerName(p.id) }))}
          value={values.id}
          onChange={draft.setId}
        />
      )}
      {!first && <Switch label='Attivo' checked={values.on} onChange={draft.setOn} />}
      <KeyField
        label='Chiave API'
        current={provider.key}
        error={error.key}
        value={values.key}
        onChange={draft.setKey}
      />
      <Models provider={values.id} models={values.models} change={draft.setModels} first={first} />
      <TextField
        label='Tetto mensile (USD)'
        inputMode='decimal'
        hint='Vuoto: nessun tetto.'
        error={error.cap}
        value={values.cap}
        onChange={draft.setCap}
      />
    </>
  )
}
