import { useEffect, useState } from 'react'
import { Button, Callout } from '@learnn/brand'
import { repositoryNotice } from './repository'
import { TuneForm } from './TuneForm'
import type { SaveOutcome, TuneValues, TuneView } from './tune-values'

type Step =
  | { kind: 'loading' | 'refused' | 'unavailable' }
  | { kind: 'unlinked'; linkUrl: string }
  | { kind: 'open'; view: TuneView }

interface TunePageProps {
  path: string
  token: string
  fetch: typeof fetch
  navigate: (url: string) => void
}

function useTune({ path, token, fetch, navigate }: TunePageProps) {
  const [step, setStep] = useState<Step>({ kind: 'loading' })

  /** The answer, or undefined once the page has moved on. */
  const post = async (action: 'view' | 'save', values?: TuneValues) => {
    const res = await fetch(`/api/tune/${action}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token, values }),
    })
    const body = await res.json().catch(() => ({}))
    if (res.status === 401) navigate(`/sign-in?return=${encodeURIComponent(path)}`)
    else if (res.status === 403) setStep({ kind: 'refused' })
    else if (res.status === 409) setStep({ kind: 'unlinked', linkUrl: body.linkUrl })
    else return { status: res.status, body }
    return undefined
  }

  useEffect(() => {
    post('view')
      .then(res => {
        if (res)
          setStep(res.status === 200 ? { kind: 'open', view: res.body } : { kind: 'unavailable' })
      })
      .catch(() => setStep({ kind: 'unavailable' }))
  }, [token])

  const save = async (values: TuneValues): Promise<SaveOutcome> => {
    const res = await post('save', values).catch(() => ({ status: 0, body: {} }))
    if (res?.status === 422) {
      if (res.body.error === 'sandbox_locked') return { locked: res.body.locked }
      const notice = repositoryNotice(res.body)
      return notice ? { notice } : { allowed: res.body.allowed }
    }
    return res?.status === 200 ? 'sent' : 'failed'
  }

  return { step, save }
}

function Notice({ step }: { step: Step }) {
  if (step.kind === 'refused')
    return (
      <div role='alert' className='mt-6'>
        <Callout type='warning' title='Link non valido'>
          Il link è scaduto o non può essere usato. Scrivi <code>tune</code> nella chat per averne
          uno nuovo.
        </Callout>
      </div>
    )
  if (step.kind === 'unavailable')
    return (
      <div role='alert' className='mt-6'>
        <Callout type='warning' title='Tune non disponibile'>
          Riprova tra poco.
        </Callout>
      </div>
    )
  if (step.kind === 'unlinked')
    return (
      <div role='status' className='mt-6 flex max-w-xl flex-col items-start gap-4'>
        <Callout type='info' title='Prima collega la tua identità'>
          Conferma il collegamento sul web e nella chat, poi riapri il link di Tune.
        </Callout>
        <Button as='a' href={step.linkUrl}>
          Collega identità
        </Button>
      </div>
    )
  return null
}

export function TunePage(props: TunePageProps) {
  const { step, save } = useTune(props)
  return (
    <>
      <h1 className='text-2xl font-bold'>Tune</h1>
      <p className='mt-1 text-tag-muted'>Impostazioni di questo thread · link personale</p>
      <Notice step={step} />
      {step.kind === 'open' && <TuneForm view={step.view} save={save} />}
    </>
  )
}
