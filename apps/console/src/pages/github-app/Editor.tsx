import { Button, Card, TextField } from '@learnn/brand'
import { useEffect, useId, useRef, useState } from 'react'
import { Alert } from '../SettingsPage'
import type { Refusal, SaveResult } from '../useSettings'
import type { GitHubApp } from './github-app'
import { Timing } from './Timing'

const WRONG: Record<string, string> = {
  appId: 'L’App ID è numerico: copialo dalle impostazioni dell’App su GitHub.',
  privateKey: 'Incolla l’intera chiave privata RSA, in formato PEM.',
}

const REASONS: Record<string, string> = {
  key_refused:
    'App ID e chiave non corrispondono. Verifica che la chiave appartenga all’App indicata e riprova.',
  key_unreachable: 'GitHub non ha risposto: chiave non verificata. Riprova tra poco.',
}

function failure({ error }: Refusal, active: boolean): string {
  const reason = REASONS[error ?? ''] ?? 'Salvataggio non riuscito. Riprova tra poco.'
  return `${reason} ${active ? 'La configurazione attiva resta invariata.' : 'Nessuna credenziale salvata.'}`
}

interface EditorProps {
  app: GitHubApp
  sending: boolean
  save: (change: object) => Promise<SaveResult>
  /** Absent when there is no App to go back to. */
  cancel: (() => void) | undefined
}

/** The key leaves the state as soon as it is sent. */
function useCredentials({ app, save }: Pick<EditorProps, 'app' | 'save'>) {
  const [appId, setAppId] = useState(app.appId ?? '')
  const [privateKey, setPrivateKey] = useState('')
  const [refusal, setRefusal] = useState<Refusal>()

  const submit = async () => {
    setRefusal(undefined)
    setPrivateKey('')
    const result = await save({ appId, privateKey })
    if (!result.ok) setRefusal(result.refusal)
  }

  return { appId, setAppId, privateKey, setPrivateKey, refusal, submit }
}

type Credentials = ReturnType<typeof useCredentials>

function Fields({ appId, setAppId, privateKey, setPrivateKey, refusal }: Credentials) {
  const wrong = refusal?.field
  return (
    <>
      <TextField
        label='App ID'
        inputMode='numeric'
        value={appId}
        onChange={setAppId}
        {...(wrong === 'appId' && { error: WRONG.appId! })}
      />
      <TextField
        label='Nuova chiave privata'
        type='password'
        hint='La chiave salvata non è mai visibile. Per ruotarla, mantieni lo stesso App ID e usa una nuova chiave.'
        value={privateKey}
        onChange={setPrivateKey}
        {...(wrong === 'privateKey' && { error: WRONG.privateKey! })}
      />
    </>
  )
}

export function Editor({ app, sending, save, cancel }: EditorProps) {
  const credentials = useCredentials({ app, save })
  const { refusal, submit } = credentials
  const id = useId()
  const form = useRef<HTMLFormElement>(null)
  useEffect(() => {
    if (cancel) form.current?.querySelector('input')?.focus()
  }, [])

  return (
    <section aria-labelledby={id}>
      <Card className='flex flex-col gap-4'>
        <h2 id={id} className='text-lg font-semibold'>
          {app.source === 'console' ? 'Sostituisci credenziali' : 'Configura in console'}
        </h2>
        <p className='text-sm text-tag-muted'>
          {app.source
            ? 'Una coppia valida sostituisce le credenziali attive anche con accesso parziale.'
            : 'Nessuna App in console o nell’ambiente. Salva App ID e chiave insieme. Se sono validi, puoi salvare anche senza accesso ai repository.'}
        </p>
        {refusal && !WRONG[refusal.field ?? ''] && (
          <Alert>{failure(refusal, Boolean(app.source))}</Alert>
        )}
        <form
          ref={form}
          className='flex flex-col gap-4'
          onSubmit={e => {
            e.preventDefault()
            void submit()
          }}>
          <Fields {...credentials} />
          <Timing />
          <div className='flex flex-wrap justify-end gap-2'>
            {cancel && (
              <Button variant='ghost' disabled={sending} onClick={cancel}>
                Annulla
              </Button>
            )}
            <Button type='submit' disabled={sending}>
              Salva e verifica
            </Button>
          </div>
        </form>
      </Card>
    </section>
  )
}
