import { Button, Card } from '@learnn/brand'
import type { ReactNode } from 'react'
import { Alert } from '../../page'
import { FAILED } from '../keys'
import type { Provider } from '../providers/provider'
import {
  ProviderFields,
  useProviderDraft,
  type ProviderDraftProps,
} from '../providers/ProviderFields'
import { SettingsForm } from '../SettingsForm'
import { useSettings, type PageProps } from '../useSettings'
import { VerifyActions } from './VerifyActions'

function Panel({ children }: { children: ReactNode }) {
  return (
    <Card className='mt-6 flex flex-col gap-4'>
      <h2 className='text-lg font-semibold'>Primo provider AI</h2>
      {children}
    </Card>
  )
}

function alertText({ key, cap, other }: { key?: string; cap?: string; other?: string }) {
  if (other === FAILED) return FAILED
  const reason = key || cap ? 'Controlla il campo segnalato.' : other
  return reason && `${reason} Non è stato salvato nulla.`
}

function FirstProvider({ sending, ...props }: ProviderDraftProps & { sending: boolean }) {
  const draft = useProviderDraft(props)
  const alert = alertText(draft.error)
  return (
    <>
      {alert && <Alert title='Provider non salvato'>{alert}</Alert>}
      <Panel>
        <SettingsForm
          sending={sending}
          submit={draft.submit}
          actions={<VerifyActions sending={sending} />}>
          <ProviderFields draft={draft} first />
        </SettingsForm>
      </Panel>
    </>
  )
}

interface ProviderStepProps extends Pick<ProviderDraftProps, 'save'> {
  sending: boolean
  page: PageProps
}

export function ProviderStep({ sending, save, page }: ProviderStepProps) {
  const { state } = useSettings<{ providers: Provider[] }>('/api/providers', page)
  if (state === 'loading') return null
  if (typeof state !== 'object') return <Alert>Provider non disponibili. Riprova tra poco.</Alert>
  // Those with a key in the environment come first: only their models are missing.
  const choices = [
    ...state.providers.filter(p => p.key && !p.models.length),
    ...state.providers.filter(p => !p.key),
  ]
  if (choices.length) return <FirstProvider choices={choices} sending={sending} save={save} />
  return (
    <Panel>
      <p className='text-sm text-tag-muted'>
        Le chiavi ci sono già, ma nessun provider è attivo: attivane uno.
      </p>
      <div>
        <Button as='a' className='inline-block' href='/provider-ai'>
          Apri Provider AI
        </Button>
      </div>
    </Panel>
  )
}
