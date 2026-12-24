import { Button, Callout, Card } from '@learnn/brand'
import { useEffect, useState } from 'react'

interface ChatUser {
  id: string
  platform: string
}

type Step =
  | { kind: 'loading' }
  | { kind: 'confirm'; user: ChatUser }
  | { kind: 'sending'; user: ChatUser }
  | { kind: 'linked'; user: ChatUser }
  | { kind: 'sent' }
  | { kind: 'refused'; doubleLink: boolean }

interface LinkPageProps {
  email: string
  path: string
  token: string
  fetch: typeof fetch
  navigate: (url: string) => void
}

function useLink({ path, token, fetch, navigate }: Omit<LinkPageProps, 'email'>) {
  const [step, setStep] = useState<Step>({ kind: 'loading' })

  const post = async (endpoint: 'preview' | 'confirm') => {
    const res = await fetch(`/api/link/${endpoint}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token }),
    })
    if (res.status === 401) {
      navigate(`/sign-in?return=${encodeURIComponent(path)}`)
      return undefined
    }
    return { ok: res.ok, body: await res.json().catch(() => ({})) }
  }

  const refused = (body?: { error?: string }): Step => ({
    kind: 'refused',
    doubleLink: body?.error === 'already_linked',
  })

  useEffect(() => {
    post('preview')
      .then(res => {
        if (!res) return
        if (!res.ok) setStep(refused(res.body))
        else setStep({ kind: res.body.status, user: res.body.user })
      })
      .catch(() => setStep(refused()))
  }, [token])

  const confirm = async (user: ChatUser) => {
    setStep({ kind: 'sending', user })
    try {
      const res = await post('confirm')
      if (res) setStep(res.ok ? { kind: 'sent' } : refused(res.body))
    } catch {
      setStep(refused())
    }
  }

  return { step, confirm }
}

function Notice({ step, email }: { step: Step; email: string }) {
  if (step.kind === 'refused')
    return (
      <div role='alert' className='mt-6'>
        <Callout type='warning' title='Collegamento non riuscito'>
          Il link non è valido, è scaduto o non può essere usato. Scrivi <code>link</code> nella
          chat per ottenere un nuovo link.
          {step.doubleLink && ' Se vuoi cambiare account, usa prima unlink.'}
        </Callout>
      </div>
    )
  if (step.kind === 'sent')
    return (
      <div role='status' className='mt-6'>
        <Callout type='info' title='Manca un ultimo passo'>
          Torna nella chat e conferma lì il collegamento.
        </Callout>
      </div>
    )
  if (step.kind === 'linked')
    return (
      <div role='status' className='mt-6'>
        <Callout type='info' title='Già collegato'>
          L&apos;utente {step.user.id} di {step.user.platform} è già collegato a {email}.
        </Callout>
      </div>
    )
  return null
}

export function LinkPage({ email, ...rest }: LinkPageProps) {
  const { step, confirm } = useLink(rest)
  return (
    <>
      <h1 className='text-2xl font-bold'>Collega identità</h1>
      <p className='mt-1 text-tag-muted'>Link personale monouso</p>
      <Notice step={step} email={email} />
      {(step.kind === 'confirm' || step.kind === 'sending') && (
        <Card className='mt-6 flex max-w-md flex-col gap-4'>
          <h2 className='text-lg font-semibold'>Conferma sul web</h2>
          <p>
            Hai effettuato l&apos;accesso come {email}. Vuoi collegare l&apos;utente {step.user.id}{' '}
            di {step.user.platform}?
          </p>
          <div className='flex items-center gap-3'>
            <Button disabled={step.kind === 'sending'} onClick={() => confirm(step.user)}>
              Conferma utente chat
            </Button>
            <Button as='a' variant='ghost' href='/'>
              Annulla
            </Button>
          </div>
        </Card>
      )}
    </>
  )
}
