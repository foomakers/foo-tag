import { Button, Callout, Card } from '@learnn/brand'
import { useState } from 'react'
import { Alert } from '../../page'
import type { Refusal, SaveResult } from '../useSettings'
import type { SetupState } from './setup'
import { failureOf } from './slack-failure'
import { TokenForm, type Tokens } from './TokenForm'

function CreateApp({ manifestUrl }: { manifestUrl: string }) {
  return (
    <Card>
      <h2 className='text-lg font-semibold'>1. Crea l’app Slack</h2>
      <p className='mt-2 text-sm text-tag-muted'>
        Il link apre Slack con permessi, eventi e Request URL già compilati. Scegli il workspace,
        crea l’app e installala.
      </p>
      <div className='mt-4'>
        <Button
          as='a'
          variant='ghost'
          className='inline-block'
          href={manifestUrl}
          target='_blank'
          rel='noreferrer'>
          Crea l’app su Slack (nuova scheda)
        </Button>
      </div>
    </Card>
  )
}

interface SlackStepProps {
  setup: SetupState
  sending: boolean
  connect: (tokens: Tokens) => Promise<SaveResult>
  /** Absent when there is no summary to go back to. */
  cancel?: () => void
}

export function SlackStep({ setup, sending, connect, cancel }: SlackStepProps) {
  const [refusal, setRefusal] = useState<Refusal>()
  const failure = refusal && failureOf(refusal)

  const submit = async (tokens: Tokens) => {
    setRefusal(undefined)
    const result = await connect(tokens)
    if (!result.ok) setRefusal(result.refusal)
  }

  return (
    <>
      {failure && (
        <Alert title={failure.title}>
          {failure.text}{' '}
          {setup.slack ? 'Restano in uso i token precedenti.' : 'Non è stato salvato nulla.'}
        </Alert>
      )}
      <div className='mt-6 flex flex-col gap-6'>
        <CreateApp manifestUrl={setup.manifestUrl} />
        <TokenForm
          sending={sending}
          submit={submit}
          errors={failure?.field && { [failure.field]: failure.reason }}
          cancel={cancel}
        />
        <Callout type='tip' title='Request URL non verificata?'>
          Slack la verifica solo dopo il salvataggio dei token. Salva, poi in Slack apri Event
          Subscriptions e premi Retry.
        </Callout>
      </div>
    </>
  )
}
