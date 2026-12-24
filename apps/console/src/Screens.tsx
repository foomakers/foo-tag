import { Button, Callout, Card, Logo } from '@learnn/brand'
import type { ReactNode } from 'react'

function Centered({ children }: { children: ReactNode }) {
  return (
    <main className='flex min-h-screen items-center justify-center p-6'>
      <Card className='flex w-full max-w-md flex-col gap-6'>
        <Logo variant='full' size={40} className='max-w-full' />
        {children}
      </Card>
    </main>
  )
}

export function SignIn({ search }: { search: URLSearchParams }) {
  const back = search.get('return')
  const start = back ? `/api/auth/start?return=${encodeURIComponent(back)}` : '/api/auth/start'
  return (
    <Centered>
      <h1 className='text-2xl font-bold'>Accedi alla console</h1>
      <p className='text-tag-muted'>Usa il tuo account Google aziendale.</p>
      {search.get('error') === 'retry' && (
        <div role='alert'>
          <Callout type='warning' title='Accesso non riuscito'>
            Qualcosa è andato storto. Riprova.
          </Callout>
        </div>
      )}
      {search.has('signed-out') && (
        <div role='status'>
          <Callout type='info'>Sei uscito dalla console.</Callout>
        </div>
      )}
      <Button as='a' href={start} className='text-center'>
        Continua con Google
      </Button>
    </Centered>
  )
}

export function AccessRefused() {
  return (
    <Centered>
      <h1 className='text-2xl font-bold'>Accesso rifiutato</h1>
      <p className='text-tag-muted'>
        L&apos;account usato non appartiene al dominio aziendale. Accedi con il tuo account
        aziendale.
      </p>
      <Button as='a' href='/api/auth/start' className='text-center'>
        Usa un altro account
      </Button>
    </Centered>
  )
}

export function Unavailable() {
  return (
    <Centered>
      <h1 className='text-2xl font-bold'>Console FooTag</h1>
      <div role='alert'>
        <Callout type='warning' title='Console non disponibile'>
          Non riusciamo a contattare il servizio. Riprova tra poco.
        </Callout>
      </div>
      <Button as='a' href='/' className='text-center'>
        Riprova
      </Button>
    </Centered>
  )
}
