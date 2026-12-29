import { useEffect } from 'react'
import { DashboardPage } from './DashboardPage'
import type { PageProps } from './page'
import type { SetupState } from './pages/setup/setup'
import { useSettings } from './pages/useSettings'

/** The dashboard, or the setup for an org admin with a step to complete. */
export function HomePage(props: PageProps) {
  const { state } = useSettings<SetupState>('/api/setup', props)
  const incomplete = typeof state === 'object' && Boolean(state.next)
  useEffect(() => {
    if (incomplete) props.navigate('/setup')
  }, [incomplete])
  if (state === 'loading' || incomplete) return null
  return <DashboardPage {...props} />
}
