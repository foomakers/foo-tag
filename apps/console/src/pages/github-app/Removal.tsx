import { Button, Card } from '@learnn/brand'
import { useEffect, useId, useRef, useState } from 'react'
import { Alert } from '../SettingsPage'
import type { SaveResult } from '../useSettings'
import { Timing } from './Timing'

interface RemovalProps {
  environmentAppId: string | undefined
  sending: boolean
  remove: () => Promise<SaveResult>
  cancel: () => void
}

export function Removal({ environmentAppId, sending, remove, cancel }: RemovalProps) {
  const [failed, setFailed] = useState(false)
  const id = useId()
  const heading = useRef<HTMLHeadingElement>(null)
  useEffect(() => heading.current?.focus(), [])

  const confirm = async () => {
    setFailed(false)
    const result = await remove()
    if (!result.ok) setFailed(true)
  }

  return (
    <section aria-labelledby={id} className='mt-6'>
      <Card className='flex flex-col gap-4'>
        <h2 id={id} ref={heading} tabIndex={-1} className='text-lg font-semibold outline-none'>
          Rimuovere le credenziali dalla console?
        </h2>
        <p>
          {environmentAppId
            ? `Tornerai a usare l’App ID ${environmentAppId} dall’ambiente del servizio.`
            : 'Senza una GitHub App nell’ambiente, tornerai alla modalità precedente senza App.'}
          <br />
          La rimozione non cambia le variabili d’ambiente e non disinstalla l’App da GitHub.
        </p>
        {failed && <Alert>Rimozione non riuscita. Riprova tra poco.</Alert>}
        <Timing />
        <div className='flex flex-wrap justify-end gap-2'>
          <Button variant='ghost' disabled={sending} onClick={cancel}>
            Annulla
          </Button>
          <Button disabled={sending} onClick={confirm}>
            Conferma rimozione
          </Button>
        </div>
      </Card>
    </section>
  )
}
