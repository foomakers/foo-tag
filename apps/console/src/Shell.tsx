import { Button, Callout, Logo, NavLink, ThemeToggle } from '@learnn/brand'
import { useState, type ReactNode } from 'react'

export interface User {
  email: string
  name: string
}

interface ShellProps {
  user: User
  path: string
  fetch: typeof fetch
  navigate: (url: string) => void
  children?: ReactNode
}

const NAV = [
  { href: '/setup', label: 'Setup' },
  { href: '/dashboard', label: 'Dashboard' },
  { href: '/provider-ai', label: 'Provider AI' },
  { href: '/ambienti', label: 'Ambienti' },
  { href: '/connectors', label: 'Connectors' },
  { href: '/plugins', label: 'Plugins e Agents' },
  { href: '/canali', label: 'Canali' },
  { href: '/utenti', label: 'Utenti e ruoli' },
]

/** A section stays current on its subpages; the home shows the dashboard. */
const isCurrent = (href: string, path: string) =>
  path === href || path.startsWith(`${href}/`) || (path === '/' && href === '/dashboard')

export function Shell({ user, path, fetch, navigate, children }: ShellProps) {
  const [failed, setFailed] = useState(false)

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
    <div className='flex min-h-screen flex-col md:flex-row'>
      <aside className='flex shrink-0 flex-col gap-4 border-b border-tag-border p-4 md:w-60 md:gap-6 md:border-b-0 md:border-r'>
        <Logo variant='navbar' />
        <nav
          aria-label='Principale'
          className='flex flex-wrap gap-1 md:flex-1 md:flex-col md:flex-nowrap'>
          {NAV.map(n => (
            <NavLink key={n.href} href={n.href} current={isCurrent(n.href, path)}>
              {n.label}
            </NavLink>
          ))}
        </nav>
        <div className='flex flex-wrap items-center gap-3 md:flex-col md:items-start'>
          <ThemeToggle inline labels={{ light: 'Tema chiaro', dark: 'Tema scuro' }} />
          <p className='text-sm font-medium'>{user.name}</p>
          <Button variant='ghost' onClick={signOut}>
            Esci
          </Button>
        </div>
      </aside>
      <main className='min-w-0 flex-1 p-4 md:p-8'>
        {failed && (
          <div role='alert' className='mb-6'>
            <Callout type='warning' title='Uscita non riuscita'>
              Riprova tra poco.
            </Callout>
          </div>
        )}
        {children || <h1 className='text-2xl font-bold'>Pagina non trovata</h1>}
      </main>
    </div>
  )
}
