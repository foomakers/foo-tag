import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { App } from '../../App'
import { fakeApi, type Answer } from '../fakeApi'

afterEach(cleanup)

const catalogo = 'officina-demo/catalogo'
const pagamenti = 'officina-demo/pagamenti'
const ricerca = 'officina-demo/ricerca'
const installUrl = 'https://github.com/apps/atlante-demo/installations/new'
const partial = {
  source: 'console',
  appId: '81042',
  environmentAppId: '81016',
  name: 'Atlante Demo',
  installUrl,
  repositories: [
    { repo: catalogo, status: 'verified' },
    { repo: pagamenti, status: 'blocked', cause: 'not-installed' },
    { repo: ricerca, status: 'unknown' },
  ],
}
const verified = {
  ...partial,
  repositories: partial.repositories.map(({ repo }) => ({ repo, status: 'verified' })),
}
const environment = {
  ...partial,
  source: 'environment',
  appId: '81016',
  name: 'Levante Demo',
}
const none = { source: null, repositories: [] }
const shown = (body: object): Answer => ({ status: 200, body })
const saved = shown({ status: 'saved' })
const PEM = '-----BEGIN PRIVATE KEY-----abc-----END PRIVATE KEY-----'

async function open(lists: object[], save: Answer = saved) {
  const { fetch, sent } = fakeApi('/api/github-app', lists.map(shown), save)
  render(<App path='/connectors/github-app' fetch={fetch} navigate={() => {}} />)
  await screen.findAllByText(/Installazione su GitHub|Tutti i repository|con accesso verificato/)
  return { sent }
}
const main = () => screen.getByRole('main').textContent ?? ''
const button = (name: string) => screen.getByRole('button', { name })
const click = (name: string) => fireEvent.click(button(name))
const field = (label: string) => screen.getByLabelText<HTMLInputElement>(label)
const type = (label: string, value: string) => fireEvent.change(field(label), { target: { value } })
const submit = (privateKey = PEM, appId?: string) => {
  if (appId) type('App ID', appId)
  type('Nuova chiave privata', privateKey)
  click('Salva e verifica')
}
const row = (repo: string) => screen.getByText(repo).closest('li')?.textContent

describe('active App (AC1, AC3)', () => {
  it('shows name, App ID, source and each verified result', async () => {
    await open([partial])
    expect(screen.getByRole('heading', { level: 1, name: 'GitHub App' })).toBeTruthy()
    expect(main()).toMatch(/Accesso parziale/)
    const active = screen.getByRole('region', { name: 'Configurazione attiva' }).textContent
    expect(active).toMatch(/Atlante Demo.*App ID 81042.*Fonte attiva · Console/)
    expect(active).toMatch(/La console prevale sull’ambiente/)
    expect(main()).toMatch(/1 su 3 con accesso verificato/)
    expect(row(catalogo)).toMatch(/Verificato.*Tutti i permessi richiesti sono presenti/)
    expect(row(pagamenti)).toMatch(/Bloccato.*Aggiungi il repository all’installazione/)
    expect(row(ricerca)).toMatch(/Sconosciuto.*Verifica non disponibile. Riprova/)
    expect(main()).toMatch(/Entro 60 secondi.*solo le nuove credenziali.*con quelle precedenti/)
  })

  it('sits under Connectors', async () => {
    await open([partial])
    const nav = within(screen.getByRole('navigation', { name: 'Principale' }))
    expect(nav.getByRole('link', { name: 'Connectors' }).getAttribute('aria-current')).toBe('page')
    expect(nav.getByRole('link', { name: 'Dashboard' }).getAttribute('aria-current')).toBeNull()
    const crumbs = within(screen.getByRole('navigation', { name: 'Percorso' }))
    expect(crumbs.getByRole('link', { name: 'Connectors' }).getAttribute('href')).toBe(
      '/connectors',
    )
  })

  it('guides who has no access: installation, permissions, who can approve, recheck', async () => {
    await open([partial])
    const guide = screen.getByRole('region', { name: 'Installazione su GitHub' })
    expect(guide.textContent).toMatch(/owner dell’organizzazione.*admin del repository/)
    expect(guide.textContent).toMatch(/solo i repository da collegare/)
    expect(guide.textContent).toMatch(
      /Contents.*Lettura.*Metadata.*Lettura.*Issues.*Lettura e scrittura/,
    )
    expect(guide.textContent).toMatch(/Riprova/)
    const link = within(guide).getByRole('link', { name: /Installa su GitHub/ })
    expect(link.getAttribute('href')).toBe(installUrl)
    expect(link.getAttribute('target')).toBe('_blank')
    expect(link.getAttribute('rel')).toContain('noreferrer')
  })

  it.each([
    ['suspended', /sospesa/],
    ['permission-not-granted', /Mancano permessi.*Contents.*Issues/],
  ])('explains %s', async (cause, text) => {
    await open([{ ...partial, repositories: [{ repo: catalogo, status: 'blocked', cause }] }])
    expect(row(catalogo)).toMatch(text)
    expect(main()).toMatch(/Accesso bloccato/)
  })

  it('claims access only when every repository was verified, and then needs no guide', async () => {
    await open([verified])
    expect(main()).toMatch(/Accesso verificato/)
    expect(main()).toMatch(/3 su 3 con accesso verificato/)
    expect(screen.queryByRole('region', { name: 'Installazione su GitHub' })).toBeNull()
  })

  it('claims nothing when no check answered or no repository is bound', async () => {
    const unknown = [{ repo: catalogo, status: 'unknown' }]
    await open([{ ...partial, problem: 'unreachable', repositories: unknown }])
    expect(main()).toMatch(/Accesso sconosciuto/)
    cleanup()
    await open([{ ...partial, repositories: [] }])
    expect(main()).toMatch(/Nessun repository collegato/)
    expect(main()).not.toMatch(/Accesso verificato/)
  })

  it.each([
    ['unreadable', /non è leggibile.*nuovi accessi sono bloccati/],
    ['refused', /GitHub rifiuta le credenziali attive/],
  ])('says the credentials in use are %s', async (problem, text) => {
    const repositories = [{ repo: catalogo, status: 'unknown' }]
    const { source, appId, environmentAppId } = partial
    await open([{ source, appId, environmentAppId, problem, repositories }])
    expect(screen.getByRole('alert').textContent).toMatch(text)
    expect(main()).toMatch(/Credenziali da sostituire/)
    expect(main()).toMatch(/App ID 81042/)
    expect(button('Sostituisci credenziali')).toBeTruthy()
    expect(screen.queryByRole('link', { name: /Installa su GitHub/ })).toBeNull()
  })

  it('offers no removal for the environment App', async () => {
    await open([environment])
    expect(main()).toMatch(/Fonte attiva · Ambiente/)
    expect(main()).toMatch(/Nessuna credenziale in console/)
    expect(button('Configura in console')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Rimuovi' })).toBeNull()
  })
})

describe('recheck (AC3)', () => {
  it('shows the new results and says so only once they are there', async () => {
    await open([partial, verified])
    click('Riprova')
    expect(screen.queryByRole('status')).toBeNull()
    expect((await screen.findByRole('status')).textContent).toMatch(
      /Tutti i repository sono accessibili/,
    )
    expect(row(pagamenti)).toMatch(/Verificato/)
  })

  it('says what is still not verified', async () => {
    await open([partial])
    click('Riprova')
    expect((await screen.findByRole('status')).textContent).toMatch(/Controlla i repository/)
    expect(main()).toMatch(/1 su 3 con accesso verificato/)
  })
})

describe('save (AC2)', () => {
  it('configures the first App in the open form', async () => {
    const { sent } = await open([none, partial])
    expect(main()).toMatch(/Non configurata/)
    expect(main()).toMatch(/anche senza accesso ai repository/)
    expect(screen.queryByRole('button', { name: 'Annulla' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Riprova' })).toBeNull()
    expect(field('Nuova chiave privata').type).toBe('password')
    submit(PEM, '81042')
    expect((await screen.findByRole('status')).textContent).toMatch(
      /Credenziali salvate in console.*Controlla gli esiti/,
    )
    expect(sent).toEqual([{ appId: '81042', privateKey: PEM }])
    expect(screen.queryByLabelText('Nuova chiave privata')).toBeNull()
    expect(main()).toMatch(/1 su 3 con accesso verificato/)
  })

  it('rotates the key of the same App', async () => {
    const { sent } = await open([partial])
    click('Sostituisci credenziali')
    expect(field('App ID').value).toBe('81042')
    submit()
    expect((await screen.findByRole('status')).textContent).toMatch(
      /Chiave sostituita. App ID invariato/,
    )
    expect(sent).toEqual([{ appId: '81042', privateKey: PEM }])
  })

  it.each<[Answer, RegExp]>([
    [{ status: 422, body: { error: 'key_refused' } }, /App ID e chiave non corrispondono/],
    [{ status: 422, body: { error: 'key_unreachable' } }, /GitHub non ha risposto.*Riprova/],
    [{ status: 503, body: { error: 'unavailable' } }, /Salvataggio non riuscito.*Riprova/],
    ['network error', /Salvataggio non riuscito.*Riprova/],
  ])('keeps the form and forgets the key on %j', async (answer, reason) => {
    await open([partial], answer)
    click('Sostituisci credenziali')
    submit()
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toMatch(reason)
    expect(alert.textContent).toMatch(/La configurazione attiva resta invariata/)
    expect(field('Nuova chiave privata').value).toBe('')
    expect(main()).not.toContain('PRIVATE KEY')
  })

  it('says nothing was saved when there was no App before', async () => {
    await open([none], { status: 422, body: { error: 'key_refused' } })
    submit(PEM, '81042')
    expect((await screen.findByRole('alert')).textContent).toMatch(/Nessuna credenziale salvata/)
  })

  it.each([
    ['appId', 'App ID', /numerico/],
    ['privateKey', 'Nuova chiave privata', /PEM/],
  ])('marks a wrong %s', async (name, label, reason) => {
    await open([none], { status: 400, body: { error: 'invalid', field: name } })
    submit('x', 'y')
    await waitFor(() => expect(field(label).getAttribute('aria-invalid')).toBe('true'))
    expect(main()).toMatch(reason)
  })

  it('leaves everything as it was on Annulla', async () => {
    const { sent } = await open([partial])
    click('Sostituisci credenziali')
    type('Nuova chiave privata', PEM)
    click('Annulla')
    expect(main()).toMatch(/1 su 3 con accesso verificato/)
    click('Sostituisci credenziali')
    expect(field('Nuova chiave privata').value).toBe('')
    expect(sent).toEqual([])
  })
})

describe('removal (AC5)', () => {
  it('asks first, then goes back to the environment App', async () => {
    const { sent } = await open([partial, environment], shown({ status: 'removed' }))
    click('Rimuovi')
    expect(main()).toMatch(/Tornerai a usare l’App ID 81016 dall’ambiente/)
    expect(main()).toMatch(/non cambia le variabili d’ambiente e non disinstalla l’App/)
    expect(sent).toEqual([])
    click('Conferma rimozione')
    expect((await screen.findByRole('status')).textContent).toMatch(/ripristinata dall’ambiente/)
    expect(sent).toEqual([{ method: 'DELETE' }])
    expect(main()).toMatch(/Fonte attiva · Ambiente/)
  })

  it('goes back to no App when the environment has none', async () => {
    const { environmentAppId, ...alone } = partial
    expect(environmentAppId).toBeTruthy()
    await open([alone, none], shown({ status: 'removed' }))
    expect(main()).toMatch(/Nessuna App nell’ambiente/)
    click('Rimuovi')
    expect(main()).toMatch(/tornerai alla modalità precedente senza App/)
    click('Conferma rimozione')
    expect((await screen.findByRole('status')).textContent).toMatch(/precedente senza App/)
    expect(main()).toMatch(/Non configurata/)
  })

  it('keeps the credentials on Annulla and says when a removal failed', async () => {
    const { sent } = await open([partial], 'network error')
    click('Rimuovi')
    click('Annulla')
    expect(sent).toEqual([])
    click('Rimuovi')
    click('Conferma rimozione')
    expect((await screen.findByRole('alert')).textContent).toMatch(/Rimozione non riuscita/)
  })
})

it('another role sees the reason and nothing about the App', async () => {
  const refused = { status: 403, body: { error: 'org_admin_required' } }
  const { fetch } = fakeApi('/api/github-app', [refused], saved)
  render(<App path='/connectors/github-app' fetch={fetch} navigate={() => {}} />)
  expect((await screen.findByRole('alert')).textContent).toMatch(/Solo un admin org/)
  expect(screen.queryByRole('region')).toBeNull()
  expect(screen.queryByRole('button', { name: /credenziali|Riprova/ })).toBeNull()
})
