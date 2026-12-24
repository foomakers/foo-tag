import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { App } from './App'

afterEach(cleanup)

const ada = {
  id: 'g-1',
  email: 'ada@example.com',
  name: 'Ada Rossi',
  platforms: ['Slack', 'Telegram'],
  orgAdmin: true,
  adminOf: ['C1'],
}
const bob = {
  id: 'g-2',
  email: 'bob@example.com',
  name: 'Bob Neri',
  platforms: ['Slack'],
  orgAdmin: false,
  adminOf: ['C1', 'C2'],
}
const eve = {
  id: 'g-3',
  email: 'eve@example.com',
  name: 'Eve Riva',
  platforms: [],
  orgAdmin: false,
  adminOf: [],
}
const channels = ['C1', 'C2']

type Answer = { status: number; body?: unknown } | 'network error'
const listed = (...users: object[]): Answer => ({ status: 200, body: { users, channels } })

/** Lists answer in turn, the last one again; every role change gets the same answer. */
function open(lists: Answer[], change: Answer = { status: 200, body: { status: 'applied' } }) {
  const sent: unknown[] = []
  const visited: string[] = []
  const answerOf = (url: string, init?: RequestInit): Answer => {
    if (url === '/api/session') return { status: 200, body: { user: ada } }
    if (url === '/api/users') return (lists.length > 1 ? lists.shift() : lists[0]) as Answer
    sent.push(JSON.parse(String(init?.body)))
    return change
  }
  const fetch = async (url: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const answer = answerOf(String(url), init)
    if (answer === 'network error') throw new TypeError('Failed to fetch')
    return new Response(JSON.stringify(answer.body ?? {}), { status: answer.status })
  }
  render(<App path='/utenti' fetch={fetch} navigate={url => void visited.push(url)} />)
  return { sent, visited }
}
const row = async (name: RegExp) =>
  within(await screen.findByRole('table', { name: 'Utenti' })).getByRole('row', { name })
const choose = async (name: RegExp, role: string) => {
  const within_ = within(await row(name))
  fireEvent.change(within_.getByRole('combobox'), { target: { value: role } })
  return within_.getByRole('button')
}

describe('users and roles page (AC1)', () => {
  it('lists each user with chat clients and highest role', async () => {
    open([listed(ada, bob, eve)])
    expect((await row(/Ada/)).textContent).toMatch(/ada@example\.com.*Slack, Telegram.*Admin org/)
    expect((await row(/Bob/)).textContent).toMatch(/Slack.*Admin di C1, C2/)
    expect((await row(/Eve/)).textContent).toMatch(/non collegato.*Membro/)
    expect(screen.getByRole('heading', { level: 1, name: 'Utenti e ruoli' })).toBeDefined()
    const nav = screen.getByRole('link', { name: 'Utenti e ruoli' })
    expect(nav.getAttribute('aria-current')).toBe('page')
  })

  it('says what each role can do, not by symbol alone', async () => {
    open([listed(ada)])
    const table = within(await screen.findByRole('table', { name: 'Cosa può fare ogni ruolo' }))
    const cells = (name: RegExp) =>
      within(table.getByRole('row', { name }))
        .getAllByRole('cell')
        .map(c => c.textContent)
    expect(cells(/^Tune del thread/)).toEqual(['✓Sì', '✓Sì', '✓Sì'])
    expect(cells(/^Default del canale/)).toEqual(['—No', '✓Sì (propri)', '✓Sì'])
    expect(cells(/^Default dell/)).toEqual(['—No', '—No', '✓Sì'])
    expect(cells(/^Provider, chiavi, ruoli/)).toEqual(['—No', '—No', '✓Sì'])
  })

  it('gives a role and shows it in the list', async () => {
    const { sent } = open([listed(ada, eve), listed(ada, { ...eve, orgAdmin: true })])
    const button = await choose(/Eve/, 'org-admin')
    expect(button.textContent).toBe('Assegna')
    fireEvent.click(button)
    expect((await screen.findByRole('status')).textContent).toMatch(/prossima richiesta/)
    await waitFor(async () => expect((await row(/Eve/)).textContent).toMatch(/Admin org.*Rimuovi/))
    expect(sent).toEqual([{ userId: 'g-3', role: 'org-admin', action: 'add' }])
  })

  it('removes channel admin of the chosen channel', async () => {
    const { sent } = open([listed(ada, bob)])
    const button = await choose(/Bob/, 'C2')
    expect(button.textContent).toBe('Rimuovi')
    fireEvent.click(button)
    await screen.findByRole('status')
    expect(sent).toEqual([
      { userId: 'g-2', role: 'channel-admin', channelId: 'C2', action: 'remove' },
    ])
  })

  it.each<[string, Answer, RegExp]>([
    [
      'the last org admin',
      { status: 409, body: { error: 'last_org_admin' } },
      /almeno un admin org/,
    ],
    ['no linked chat user', { status: 409, body: { error: 'link_required' } }, /collegare.*link/],
    ['a store failure', { status: 503, body: { error: 'unavailable' } }, /Riprova/],
    ['no network', 'network error', /Riprova/],
  ])(
    'shows the refusal for %s and leaves the list as the server has it',
    async (_, answer, text) => {
      open([listed(ada, eve)], answer)
      fireEvent.click(await choose(/Ada/, 'org-admin'))
      expect((await screen.findByRole('alert')).textContent).toMatch(text)
      expect((await row(/Ada/)).textContent).toMatch(/Admin org/)
      expect(screen.queryByRole('status')).toBeNull()
    },
  )

  it('shows no list to anyone but an org admin', async () => {
    open([{ status: 403, body: { error: 'org_admin_required' } }])
    expect((await screen.findByRole('alert')).textContent).toMatch(/Solo un admin org/)
    expect(screen.queryByRole('table')).toBeNull()
  })

  it('closes the list to an admin demoted while on the page', async () => {
    const refused = { status: 403, body: { error: 'org_admin_required' } }
    open([listed(ada, eve), refused], refused)
    fireEvent.click(await choose(/Eve/, 'org-admin'))
    await waitFor(() => expect(screen.queryByRole('table')).toBeNull())
    expect(screen.getByRole('alert').textContent).toMatch(/Solo un admin org/)
  })

  it('says when the list cannot be read', async () => {
    open(['network error'])
    expect((await screen.findByRole('alert')).textContent).toMatch(/Riprova/)
  })

  it('goes to sign-in when the session has ended', async () => {
    const { visited } = open([{ status: 401 }])
    await waitFor(() => expect(visited).toEqual(['/sign-in?return=%2Futenti']))
  })
})
