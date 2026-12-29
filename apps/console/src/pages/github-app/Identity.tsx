import { Button, Card, GitHubIcon } from '@learnn/brand'
import { useEffect, useRef } from 'react'
import { sourceText, type GitHubApp } from './github-app'

export type View = 'access' | 'edit' | 'remove'

interface ActionsProps {
  console: boolean
  /** The view just left: focus goes back to the button that opened it. */
  left: View
  open: (view: View) => void
}

function Actions({ console, left, open }: ActionsProps) {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => ref.current?.querySelector<HTMLElement>(`[data-opens='${left}']`)?.focus(), [])
  return (
    <div ref={ref} className='flex flex-wrap gap-2'>
      <Button variant='ghost' data-opens='edit' onClick={() => open('edit')}>
        {console ? 'Sostituisci credenziali' : 'Configura in console'}
      </Button>
      {console && (
        <Button variant='ghost' data-opens='remove' onClick={() => open('remove')}>
          Rimuovi
        </Button>
      )}
    </div>
  )
}

function priority({ source, environmentAppId }: GitHubApp): string {
  if (source !== 'console') return 'Nessuna credenziale in console.'
  return environmentAppId ? 'La console prevale sull’ambiente.' : 'Nessuna App nell’ambiente.'
}

interface IdentityProps {
  app: GitHubApp
  view: View
  left: View
  open: (view: View) => void
}

/** The App in use and where its credentials come from. */
export function Identity({ app, view, left, open }: IdentityProps) {
  return (
    <section aria-label='Configurazione attiva' className='mt-6'>
      <Card className='flex flex-wrap items-center justify-between gap-4'>
        <div className='flex items-center gap-3'>
          <GitHubIcon className='h-8 w-8 shrink-0' />
          <div>
            <h2 className='text-lg font-semibold'>{app.name ?? 'Nome non disponibile'}</h2>
            <p className='text-sm text-tag-muted'>
              App ID <code className='font-mono'>{app.appId}</code>
            </p>
          </div>
        </div>
        <div>
          <p className='font-semibold'>{sourceText(app)}</p>
          <p className='text-sm text-tag-muted'>{priority(app)}</p>
        </div>
        {view === 'access' && (
          <Actions console={app.source === 'console'} left={left} open={open} />
        )}
      </Card>
    </section>
  )
}
