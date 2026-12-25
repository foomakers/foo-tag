import { Badge } from '@learnn/brand'
import { useState } from 'react'
import { Alert, SettingsPage } from '../SettingsPage'
import { useSettings, type PageProps } from '../useSettings'
import { Access } from './Access'
import { Editor } from './Editor'
import { allVerified, mustReplace, statusOf, type GitHubApp } from './github-app'
import { Guide } from './Guide'
import { Identity, type View } from './Identity'
import { Removal } from './Removal'
import { Timing } from './Timing'

const PROBLEMS = {
  unreadable:
    'La chiave in uso non è leggibile: i nuovi accessi sono bloccati. Salva una nuova chiave.',
  refused: 'GitHub rifiuta le credenziali attive: sostituiscile.',
  unreachable: 'GitHub non risponde: accesso non verificato. Riprova tra poco.',
}

function savedNotice(before: GitHubApp, { appId }: { appId?: unknown }): string {
  return before.source === 'console' && before.appId === appId
    ? 'Chiave sostituita. App ID invariato.'
    : 'Credenziali salvate in console. Controlla gli esiti per ciascun repository.'
}

const removedNotice = ({ environmentAppId }: GitHubApp) =>
  environmentAppId
    ? 'Credenziali rimosse dalla console. Fonte ripristinata dall’ambiente.'
    : 'Credenziali rimosse. Ripristinata la modalità precedente senza App.'

const checkedNotice = (app: GitHubApp) =>
  `Verifica completata. ${
    allVerified(app)
      ? 'Tutti i repository sono accessibili.'
      : 'Controlla i repository non ancora verificati.'
  }`

function useGitHubApp(props: PageProps) {
  const settings = useSettings<GitHubApp>('/api/github-app', props)
  /** `left` is the view just closed. */
  const [{ view, left }, setViews] = useState<{ view: View; left: View }>({
    view: 'access',
    left: 'access',
  })
  const [notice, setNotice] = useState<string>()
  const open = (next: View) => {
    setNotice(undefined)
    setViews(v => ({ view: next, left: v.view }))
  }
  const done = (text: string) => {
    setViews({ view: 'access', left: 'access' })
    setNotice(text)
  }
  const save = (app: GitHubApp) => async (change: { appId?: unknown }) => {
    setNotice(undefined)
    const result = await settings.save(change)
    if (result.ok) done(savedNotice(app, change))
    return result
  }
  const remove = (app: GitHubApp) => async () => {
    const result = await settings.remove()
    if (result.ok) done(removedNotice(app))
    return result
  }
  const recheck = async () => {
    setNotice(undefined)
    const app = await settings.reload()
    if (app) setNotice(checkedNotice(app))
  }
  return { ...settings, view, left, notice, open, save, remove, recheck }
}

type Page = ReturnType<typeof useGitHubApp>

/** The form, or the access with its installation guide. */
function Columns({ app, page }: { app: GitHubApp; page: Page }) {
  const { sending, open, save, recheck } = page
  const editing = !app.source || page.view === 'edit'
  const guided = !mustReplace(app) && (editing || !allVerified(app))
  return (
    <div className='mt-4 grid items-start gap-4 lg:grid-cols-5'>
      <div className={guided ? 'min-w-0 lg:col-span-3' : 'min-w-0 lg:col-span-5'}>
        {editing ? (
          <Editor
            app={app}
            sending={sending}
            save={save(app)}
            cancel={app.source ? () => open('access') : undefined}
          />
        ) : (
          <Access app={app} sending={sending} recheck={recheck} />
        )}
      </div>
      {guided && (
        <div className='min-w-0 lg:col-span-2'>
          <Guide installUrl={app.installUrl} />
        </div>
      )}
    </div>
  )
}

function Configuration({ app, page }: { app: GitHubApp; page: Page }) {
  const { view, left, sending, open, remove } = page
  return (
    <>
      {app.problem && <Alert>{PROBLEMS[app.problem]}</Alert>}
      {app.source && <Identity app={app} view={view} left={left} open={open} />}
      {view === 'remove' ? (
        <Removal
          environmentAppId={app.environmentAppId}
          sending={sending}
          remove={remove(app)}
          cancel={() => open('access')}
        />
      ) : (
        <Columns app={app} page={page} />
      )}
      {app.source && view === 'access' && (
        <div className='mt-4'>
          <Timing />
        </div>
      )}
    </>
  )
}

export function GitHubAppPage(props: PageProps) {
  const page = useGitHubApp(props)
  return (
    <>
      <nav aria-label='Percorso' className='mb-3 text-sm font-semibold'>
        <a href='/connectors' className='text-tag-primary underline'>
          Connectors
        </a>{' '}
        <span aria-hidden className='text-tag-muted'>
          /
        </span>{' '}
        <span aria-current='page'>GitHub App</span>
      </nav>
      <SettingsPage
        title='GitHub App'
        subtitle='Gestisci l’accesso ai repository. Gli strumenti aziendali restano nel Connector GitHub.'
        state={page.state}
        notice={page.notice}
        badge={app => {
          const { label, ...badge } = statusOf(app)
          return <Badge {...badge}>{label}</Badge>
        }}>
        {app => <Configuration app={app} page={page} />}
      </SettingsPage>
    </>
  )
}
