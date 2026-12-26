import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { App } from './App'

afterEach(cleanup)

type Answer = { status: number; body?: unknown } | 'network error'
const ada = { status: 200, body: { user: { email: 'ada@example.com', name: 'Ada Rossi' } } }

function open(path: string, answers: Record<string, Answer> = {}) {
  const calls: string[] = []
  const visited: string[] = []
  const fetch = async (url: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const call = `${init?.method ?? 'GET'} ${String(url)}`
    calls.push(call)
    const answer = answers[call]
    if (!answer || answer === 'network error') throw new TypeError('Failed to fetch')
    return new Response(answer.body ? JSON.stringify(answer.body) : null, {
      status: answer.status,
    })
  }
  render(<App path={path} fetch={fetch} navigate={url => void visited.push(url)} />)
  return { calls, visited }
}
const href = (name: string) => screen.getByRole('link', { name }).getAttribute('href')
const noShell = () => expect(screen.queryByRole('navigation')).toBeNull()

describe('shell', () => {
  it('shows logo, navigation, theme toggle, user name, sign-out and the dashboard', async () => {
    open('/', { 'GET /api/session': ada })
    expect(await screen.findByText('Ada Rossi')).toBeDefined()
    expect(screen.getByRole('img', { name: 'FooTag' })).toBeDefined()
    expect(screen.getByRole('link', { current: 'page' }).textContent).toBe('Dashboard')
    expect(await screen.findByRole('button', { name: /^Tema/ })).toBeDefined()
    expect(screen.getByRole('button', { name: 'Esci' })).toBeDefined()
    expect(screen.getByRole('heading', { level: 1, name: 'Dashboard' })).toBeDefined()
  })

  it('links only delivered pages', async () => {
    open('/', { 'GET /api/session': ada })
    await screen.findByText('Ada Rossi')
    expect(screen.getAllByRole('link').map(l => l.getAttribute('href'))).toEqual([
      '/setup',
      '/dashboard',
      '/provider-ai',
      '/ambienti',
      '/connectors',
      '/plugins',
      '/canali',
      '/utenti',
    ])
  })

  it('says so when a page does not exist', async () => {
    open('/nessuna', { 'GET /api/session': ada })
    expect(
      await screen.findByRole('heading', { level: 1, name: 'Pagina non trovata' }),
    ).toBeDefined()
    expect(screen.queryByRole('link', { current: 'page' })).toBeNull()
  })
})

describe('without a session', () => {
  it('goes to sign-in, keeping the requested page', async () => {
    const { visited } = open('/canali?id=1', { 'GET /api/session': { status: 401 } })
    await waitFor(() => expect(visited).toEqual(['/sign-in?return=%2Fcanali%3Fid%3D1']))
    noShell()
  })

  it('goes to plain sign-in from the home', async () => {
    const { visited } = open('/', { 'GET /api/session': { status: 401 } })
    await waitFor(() => expect(visited).toEqual(['/sign-in']))
  })

  it.each<[string, Answer]>([
    ['the API fails', { status: 503 }],
    ['the network fails', 'network error'],
  ])('shows an error, never the shell, when %s', async (_, answer) => {
    const { visited } = open('/', { 'GET /api/session': answer })
    expect((await screen.findByRole('alert')).textContent).toContain('Console non disponibile')
    expect(href('Riprova')).toBe('/')
    expect(visited).toEqual([])
    noShell()
  })
})

describe('sign-in screen', () => {
  it('starts Google sign-in without asking the API for a session', () => {
    const { calls } = open('/sign-in')
    expect(screen.getByRole('heading', { level: 1, name: 'Accedi alla console' })).toBeDefined()
    expect(href('Continua con Google')).toBe('/api/auth/start')
    expect(screen.queryByRole('alert')).toBeNull()
    expect(calls).toEqual([])
  })

  it('carries the requested page through a retry', () => {
    open('/sign-in?error=retry&return=%2Fcanali%3Fid%3D1')
    expect(screen.getByRole('alert').textContent).toContain('Accesso non riuscito')
    expect(href('Continua con Google')).toBe('/api/auth/start?return=%2Fcanali%3Fid%3D1')
  })

  it('confirms the sign-out', () => {
    open('/sign-in?signed-out=1')
    expect(screen.getByRole('status').textContent).toContain('Sei uscito dalla console')
  })
})

describe('access-refused screen', () => {
  it('explains the refusal and offers another account', () => {
    const { calls } = open('/access-refused')
    expect(screen.getByRole('heading', { level: 1, name: 'Accesso rifiutato' })).toBeDefined()
    expect(screen.getByText(/dominio aziendale/)).toBeDefined()
    expect(href('Usa un altro account')).toBe('/api/auth/start')
    expect(calls).toEqual([])
  })
})

describe('sign-out', () => {
  const signOut = async (answer: Answer) => {
    const app = open('/nessuna', { 'GET /api/session': ada, 'POST /api/auth/sign-out': answer })
    fireEvent.click(await screen.findByRole('button', { name: 'Esci' }))
    return app
  }

  it.each([204, 401])('leaves the console once the session is over (%i)', async status => {
    const { visited } = await signOut({ status })
    await waitFor(() => expect(visited).toEqual(['/sign-in?signed-out=1']))
  })

  it.each<[Answer]>([[{ status: 503 }], ['network error']])(
    'never claims a sign-out that failed (%j)',
    async answer => {
      const { visited } = await signOut(answer)
      expect((await screen.findByRole('alert')).textContent).toContain('Uscita non riuscita')
      expect(visited).toEqual([])
    },
  )
})
