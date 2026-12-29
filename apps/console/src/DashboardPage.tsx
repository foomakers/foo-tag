import { useEffect, useState } from 'react'
import { Alerts } from './dashboard/Alerts'
import type { Dashboard } from './dashboard/model'
import { Spending } from './dashboard/Spending'
import { Summary } from './dashboard/Summary'
import { Work } from './dashboard/Work'
import { Alert, requestOf, type PageProps } from './page'

function useDashboard(props: PageProps) {
  const [dashboard, setDashboard] = useState<Dashboard | 'unavailable'>()
  useEffect(() => {
    requestOf(props)('/api/dashboard')
      .then(({ status, body }) => {
        if (status !== 401) setDashboard(status === 200 ? (body as Dashboard) : 'unavailable')
      })
      .catch(() => setDashboard('unavailable'))
  }, [])
  return dashboard
}

export function DashboardPage(props: PageProps) {
  const dashboard = useDashboard(props)
  return (
    <>
      <h1 className='text-2xl font-bold'>Dashboard</h1>
      <p className='mt-1 text-tag-muted'>Stato del servizio e lavoro nei thread</p>
      {dashboard === 'unavailable' && <Alert>Dashboard non disponibile. Riprova tra poco.</Alert>}
      {typeof dashboard === 'object' && (
        <div className='mt-6 flex flex-col gap-6'>
          <Summary {...dashboard} />
          <Work {...dashboard.work} />
          <div className='grid gap-6 lg:grid-cols-2'>
            <Spending costs={dashboard.costs} />
            <Alerts alerts={dashboard.alerts} />
          </div>
        </div>
      )}
    </>
  )
}
