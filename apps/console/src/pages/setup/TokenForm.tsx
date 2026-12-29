import { Card, TextField } from '@learnn/brand'
import { useEffect, useRef, useState } from 'react'
import { SettingsForm } from '../SettingsForm'
import { VerifyActions } from './VerifyActions'

export interface Tokens {
  botToken: string
  signingSecret: string
}

interface TokenFormProps {
  sending: boolean
  submit: (tokens: Tokens) => Promise<void>
  errors?: Partial<Tokens>
  cancel?: () => void
}

export function TokenForm({ sending, submit, errors, cancel }: TokenFormProps) {
  const [botToken, setBotToken] = useState('')
  const [signingSecret, setSigningSecret] = useState('')
  const form = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (cancel) form.current?.querySelector('input')?.focus()
  }, [])

  return (
    <Card className='flex flex-col gap-4'>
      <h2 className='text-lg font-semibold'>2. Incolla i token</h2>
      <div ref={form}>
        <SettingsForm
          sending={sending}
          submit={() => submit({ botToken, signingSecret })}
          actions={<VerifyActions sending={sending} cancel={cancel} />}>
          <TextField
            label='Bot User OAuth Token'
            type='password'
            hint='In Slack: OAuth & Permissions. Inizia con xoxb-.'
            error={errors?.botToken}
            value={botToken}
            onChange={setBotToken}
          />
          <TextField
            label='Signing Secret'
            type='password'
            hint='In Slack: Basic Information, App Credentials.'
            error={errors?.signingSecret}
            value={signingSecret}
            onChange={setSigningSecret}
          />
          <p className='text-sm text-tag-muted'>
            Dopo il salvataggio non sono più leggibili: si possono solo sostituire.
          </p>
        </SettingsForm>
      </div>
    </Card>
  )
}
