import { useEffect, useState } from 'react'
import { LinkPage } from './LinkPage'
import { AccessRefused, SignIn, Unavailable } from './Screens'
import { Shell, type User } from './Shell'

export interface AppProps {
  path: string
  fetch: typeof fetch
  navigate: (url: string) => void
}

type Session = 'loading' | 'unavailable' | User

export function App({ path, fetch, navigate }: AppProps) {
  const url = new URL(path, 'http://console')
  const open = url.pathname === '/sign-in' || url.pathname === '/access-refused'
  const [session, setSession] = useState<Session>('loading')

  useEffect(() => {
    if (open) return
    fetch('/api/session')
      .then(async res => {
        if (res.status === 401) {
          navigate(path === '/' ? '/sign-in' : `/sign-in?return=${encodeURIComponent(path)}`)
        } else if (res.ok) setSession((await res.json()).user)
        else setSession('unavailable')
      })
      .catch(() => setSession('unavailable'))
  }, [path])

  if (url.pathname === '/sign-in') return <SignIn search={url.searchParams} />
  if (url.pathname === '/access-refused') return <AccessRefused />
  if (session === 'loading') return null
  if (session === 'unavailable') return <Unavailable />
  return (
    <Shell user={session} path={url.pathname} fetch={fetch} navigate={navigate}>
      {url.pathname === '/link' && (
        <LinkPage
          email={session.email}
          path={path}
          token={url.hash.slice(1)}
          fetch={fetch}
          navigate={navigate}
        />
      )}
    </Shell>
  )
}
