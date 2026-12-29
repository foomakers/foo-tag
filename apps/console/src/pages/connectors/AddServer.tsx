import { Dialog, TextField } from '@learnn/brand'
import { useState } from 'react'
import { FAILED, keyError } from '../keys'
import { KeyField, SettingsForm } from '../SettingsForm'
import type { Refusal, SaveResult } from '../useSettings'

const FIELDS: Record<string, string> = {
  id: 'Usa minuscole, numeri e trattini, e un nome non ancora usato.',
  url: 'Serve un indirizzo https, senza credenziali né parametri.',
}

interface AddServerProps {
  sending: boolean
  save: (change: { id: string }) => Promise<SaveResult>
  close: () => void
}

export function AddServer({ sending, save, close }: AddServerProps) {
  const [id, setId] = useState('')
  const [url, setUrl] = useState('')
  const [key, setKey] = useState('')
  const [refusal, setRefusal] = useState<Refusal>()
  const wrongKey = refusal && keyError(refusal, null)
  const wrong = (field: string) => (refusal?.field === field ? FIELDS[field] : undefined)
  const unplaced = refusal && !wrongKey && !FIELDS[refusal.field ?? '']
  const other = refusal?.error === 'no_tools' ? 'Il server non espone nessun tool.' : FAILED

  const submit = async () => {
    const change = { id, url, on: true, tools: [], channels: [], ...(key && { key }) }
    const result = await save(change)
    if (!result.ok) setRefusal(result.refusal)
  }

  return (
    <Dialog
      title='Aggiungi server MCP'
      closeLabel='Chiudi'
      error={unplaced ? other : undefined}
      onClose={close}>
      <SettingsForm sending={sending} submit={submit}>
        <TextField
          label='Nome'
          hint='Ad esempio: crm'
          error={wrong('id')}
          value={id}
          onChange={setId}
        />
        <TextField label='URL' type='url' error={wrong('url')} value={url} onChange={setUrl} />
        <KeyField
          label='Chiave di servizio'
          current={null}
          error={wrongKey}
          value={key}
          onChange={setKey}
        />
      </SettingsForm>
    </Dialog>
  )
}
