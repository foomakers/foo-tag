import { Badge, Button, Card, GitHubIcon } from '@learnn/brand'
import { useId } from 'react'
import { useSettings, type PageProps, type Settings } from '../useSettings'
import { countText, sourceText, statusOf, type GitHubApp } from './github-app'

/** No alert or status role: the Connectors below stand on their own. */
function Summary({ state }: { state: Settings<GitHubApp> }) {
  if (state === 'loading') return <p className='text-sm text-tag-muted'>Verifica in corso…</p>
  if (typeof state !== 'object')
    return <p className='text-sm text-tag-muted'>Stato non disponibile.</p>
  const { label, ...badge } = statusOf(state)
  return (
    <div className='flex flex-wrap items-center gap-x-4 gap-y-2 text-sm'>
      <Badge {...badge}>{label}</Badge>
      {state.source && (
        <>
          <span className='font-semibold'>{sourceText(state)}</span>
          <span>App ID {state.appId}</span>
          <span>{countText(state)}</span>
        </>
      )}
    </div>
  )
}

export function GitHubAppSection(props: PageProps) {
  const { state } = useSettings<GitHubApp>('/api/github-app', props)
  const id = useId()
  return (
    <section aria-labelledby={id} className='mt-6'>
      <Card className='flex flex-wrap items-center justify-between gap-4'>
        <div className='flex flex-col gap-2'>
          <h2 id={id} className='flex items-center gap-2 text-lg font-semibold'>
            <GitHubIcon className='h-5 w-5' />
            GitHub App
          </h2>
          <Summary state={state} />
          <p className='text-sm text-tag-muted'>
            Accesso ai repository. Gli strumenti aziendali restano nel Connector GitHub.
          </p>
        </div>
        <Button as='a' variant='ghost' href='/connectors/github-app'>
          Gestisci GitHub App
        </Button>
      </Card>
    </section>
  )
}
