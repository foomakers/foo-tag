import { useEffect, useState, type ReactNode } from 'react'
import { ChannelsPage } from './ChannelsPage'
import { DashboardPage } from './DashboardPage'
import { EnvironmentsPage } from './EnvironmentsPage'
import { HomePage } from './HomePage'
import { LinkPage } from './LinkPage'
import { ConnectorsPage } from './pages/connectors/ConnectorsPage'
import { GitHubAppPage } from './pages/github-app/GitHubAppPage'
import { PluginsPage } from './pages/plugins/PluginsPage'
import { ProvidersPage } from './pages/providers/ProvidersPage'
import { SetupPage } from './pages/setup/SetupPage'
import { AccessRefused, SignIn, Unavailable } from './Screens'
import { Shell, type User } from './Shell'
import { TunePage } from './TunePage'
import { UsersPage } from './UsersPage'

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
  const props = { path, fetch, navigate }
  const pages: Record<string, ReactNode> = {
    '/': <HomePage {...props} />,
    '/setup': <SetupPage {...props} />,
    '/dashboard': <DashboardPage {...props} />,
    '/link': <LinkPage email={session.email} token={url.hash.slice(1)} {...props} />,
    '/provider-ai': <ProvidersPage {...props} />,
    '/ambienti': <EnvironmentsPage {...props} />,
    '/connectors': <ConnectorsPage {...props} />,
    '/connectors/github-app': <GitHubAppPage {...props} />,
    '/plugins': <PluginsPage {...props} />,
    '/canali': <ChannelsPage {...props} />,
    '/tune': <TunePage token={url.hash.slice(1)} {...props} />,
    '/utenti': <UsersPage {...props} />,
  }
  return (
    <Shell user={session} path={url.pathname} fetch={fetch} navigate={navigate}>
      {pages[url.pathname]}
    </Shell>
  )
}
