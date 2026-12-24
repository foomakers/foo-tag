import { Button, Callout, Logo, NavLink, ThemeToggle } from '@learnn/brand'
import { useState } from 'react'

export interface User {
  email: string
  name: string
}

interface ShellProps {
  user: User
  path: string
  fetch: typeof fetch
  navigate: (url: string) => void
}

const NAV = [{ href: '/', label: 'Dashboard' }]

export function Shell({ user, path, fetch, navigate }: ShellProps) {
  const [failed, setFailed] = useState(false)
  const page = NAV.find(n => n.href === path)

  const signOut = async () => {
    setFailed(false)
    try {
      const { status } = await fetch('/api/auth/sign-out', { method: 'POST' })
      if (status === 204 || status === 401) navigate('/sign-in?signed-out=1')
      else setFailed(true)
    } catch {
      setFailed(true)
    }
  }

  return (
    <div className='flex min-h-screen'>
      <aside className='flex w-60 shrink-0 flex-col gap-6 border-r border-tag-border p-4'>
        <Logo variant='navbar' />
        <nav aria-label='Principale' className='flex flex-1 flex-col gap-1'>
          {NAV.map(n => (
            <NavLink key={n.href} href={n.href} current={n === page}>
              {n.label}
            </NavLink>
          ))}
        </nav>
        <div className='flex flex-col items-start gap-3'>
          <ThemeToggle inline labels={{ light: 'Tema chiaro', dark: 'Tema scuro' }} />
          <p className='text-sm font-medium'>{user.name}</p>
          <Button variant='ghost' onClick={signOut}>
            Esci
          </Button>
        </div>
      </aside>
      <main className='flex-1 p-8'>
        {failed && (
          <div role='alert' className='mb-6'>
            <Callout type='warning' title='Uscita non riuscita'>
              Riprova tra poco.
            </Callout>
          </div>
        )}
        <h1 className='text-2xl font-bold'>{page ? page.label : 'Pagina non trovata'}</h1>
        {page && <p className='mt-1 text-tag-muted'>Nulla da mostrare per ora.</p>}
      </main>
    </div>
  )
}
