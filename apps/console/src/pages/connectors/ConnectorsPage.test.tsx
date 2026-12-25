import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { App } from '../../App'
import { fakeApi, standInDialogs, type Answer } from '../fakeApi'

beforeAll(standInDialogs)
afterEach(cleanup)

const tool = (name: string, read: boolean, enabled: boolean) => ({ name, read, enabled })
const linear = {
  id: 'linear',
  preset: true,
  key: { source: 'console', hint: '7f2a' },
  on: true,
  status: 'available',
  tools: [
    tool('ListIssues', true, true),
    tool('ListTeams', true, false),
    tool('CreateIssue', false, true),
  ],
  channels: ['C1'],
}
const posthog = { ...linear, id: 'posthog', status: 'revoked', tools: [tool('q', true, true)] }
const notion = {
  ...linear,
  id: 'notion',
  key: null,
  on: false,
  channels: [],
  tools: [tool('fetch', true, true), tool('create', false, false)],
}
const crm = {
  ...linear,
  id: 'crm',
  preset: false,
  url: 'https://mcp.example.com/mcp',
  tools: [tool('get', false, false), tool('put', false, false)],
}
const listed = (...connectors: object[]): Answer => ({
  status: 200,
  body: { connectors, channels: ['C1', 'C2'] },
})
const all = listed(crm, linear, notion, posthog)
const saved = { status: 200, body: { status: 'saved' } }

function open(lists: Answer[] = [all], save: Answer = saved) {
  const { fetch, sent } = fakeApi('/api/connectors', lists, save)
  render(<App path='/connectors' fetch={fetch} navigate={() => {}} />)
  return { sent }
}
const card = async (name: string) =>
  (await screen.findByRole('heading', { level: 2, name })).closest('article') as HTMLElement
const configure = async (name: string, action = 'Configura') => {
  const button = within(await card(name)).getByRole('button', { name: `${action}: ${name}` })
  fireEvent.click(button)
  return within(screen.getByRole('region', { name: `${name} · tool e permessi` }))
}
const type = (field: HTMLElement, value: string) => fireEvent.change(field, { target: { value } })
type Form = ReturnType<typeof within>
const submit = (form: Form) => fireEvent.click(form.getByRole('button', { name: 'Salva' }))

describe('Connectors (AC3)', () => {
  it('shows each Connector with its state, tools and action', async () => {
    open()
    expect((await card('Linear')).textContent).toMatch(/attivo.*2 tool · 1 di scrittura abilitato/)
    expect((await card('PostHog')).textContent).toMatch(/chiave scaduta.*1 tool · sola lettura/)
    expect((await card('Notion')).textContent).toMatch(/spento.*Dal catalogo/)
    expect(within(await card('PostHog')).getByRole('button').textContent).toBe('Aggiorna chiave')
    expect(within(await card('Notion')).getByRole('button').textContent).toBe('Attiva')
    const nav = screen.getByRole('link', { name: 'Connectors' })
    expect(nav.getAttribute('aria-current')).toBe('page')
  })

  it('reopens a saved Connector with its tools and channels together', async () => {
    open()
    const form = await configure('Linear')
    const checked = form.getAllByRole<HTMLInputElement>('checkbox').filter(c => c.checked)
    expect(checked.map(c => c.closest('label')?.textContent)).toEqual([
      'Abilita ListIssues',
      'Abilita CreateIssue',
      'C1',
    ])
    expect(form.getByRole('row', { name: /ListIssues/ }).textContent).toContain('lettura')
    expect(form.getByRole('row', { name: /CreateIssue/ }).textContent).toContain('scrittura')
    expect(screen.getByRole('region', { name: /Linear/ }).textContent).toContain('••••7f2a')
  })

  it('saves tools, channels and switch without sending a key', async () => {
    const { sent } = open()
    const form = await configure('Linear')
    fireEvent.click(form.getByRole('checkbox', { name: 'Abilita ListTeams' }))
    fireEvent.click(form.getByRole('checkbox', { name: 'Abilita CreateIssue' }))
    fireEvent.click(form.getByRole('checkbox', { name: 'C1' }))
    fireEvent.click(form.getByRole('checkbox', { name: 'C2' }))
    submit(form)
    expect((await screen.findByRole('status')).textContent).toMatch(/prossima richiesta/)
    expect(sent).toEqual([
      {
        id: 'linear',
        on: true,
        tools: [
          tool('ListIssues', true, true),
          tool('ListTeams', true, true),
          tool('CreateIssue', false, false),
        ],
        channels: ['C2'],
      },
    ])
  })

  it('turns a catalog Connector on with its key', async () => {
    const { sent } = open()
    const form = await configure('Notion', 'Attiva')
    expect(form.getByRole<HTMLInputElement>('switch', { name: 'Attivo' }).checked).toBe(true)
    type(form.getByLabelText('Chiave di servizio'), 'ntn-key-0001')
    submit(form)
    await screen.findByRole('status')
    expect(sent[0]).toMatchObject({ id: 'notion', on: true, key: 'ntn-key-0001' })
  })

  it('lets the admin type the tools of a custom server only', async () => {
    const { sent } = open()
    expect((await configure('Linear')).queryAllByRole('combobox')).toEqual([])
    const form = await configure('crm')
    type(form.getByRole('combobox', { name: 'Tipo di get' }), 'lettura')
    fireEvent.click(form.getByRole('checkbox', { name: 'Abilita get' }))
    submit(form)
    await screen.findByRole('status')
    expect(sent[0]?.['tools']).toEqual([tool('get', true, true), tool('put', false, false)])
  })
})

describe('GitHub App section (#177 AC1)', () => {
  const show = (answer: Answer) => {
    const connectors = fakeApi('/api/connectors', [all], saved).fetch
    const app = fakeApi('/api/github-app', [answer], saved).fetch
    const fetch: typeof connectors = (url, init) =>
      String(url) === '/api/github-app' ? app(url, init) : connectors(url, init)
    render(<App path='/connectors' fetch={fetch} navigate={() => {}} />)
  }

  it('shows source, App ID and repository access apart from the company tools', async () => {
    show({
      status: 200,
      body: {
        source: 'console',
        appId: '81042',
        name: 'Atlante Demo',
        repositories: [
          { repo: 'officina-demo/catalogo', status: 'verified' },
          { repo: 'officina-demo/ricerca', status: 'unknown' },
        ],
      },
    })
    const section = within(await screen.findByRole('region', { name: 'GitHub App' }))
    expect(await section.findByText(/App ID 81042/)).toBeTruthy()
    const text = screen.getByRole('region', { name: 'GitHub App' }).textContent
    expect(text).toMatch(/Accesso parziale/)
    expect(text).toMatch(/Fonte attiva · Console/)
    expect(text).toMatch(/1 su 2 con accesso verificato/)
    expect(text).toMatch(/strumenti aziendali restano nel Connector GitHub/)
    const link = section.getByRole('link', { name: 'Gestisci GitHub App' })
    expect(link.getAttribute('href')).toBe('/connectors/github-app')
    expect(section.queryByRole('article')).toBeNull()
  })

  it.each<[Answer, RegExp]>([
    [{ status: 200, body: { source: null, repositories: [] } }, /Non configurata/],
    [{ status: 503, body: { error: 'unavailable' } }, /Stato non disponibile/],
  ])('says %j', async (answer, text) => {
    show(answer)
    const section = await screen.findByRole('region', { name: 'GitHub App' })
    await waitFor(() => expect(section.textContent).toMatch(text))
    expect(await card('Linear')).toBeTruthy()
    expect(within(section).getByRole('link', { name: 'Gestisci GitHub App' })).toBeTruthy()
  })
})

describe('+ Server MCP', () => {
  it('adds a server and opens its tools, all off', async () => {
    const { sent } = open([listed(linear), listed(crm, linear)])
    fireEvent.click(await screen.findByRole('button', { name: '+ Server MCP' }))
    const form = within(screen.getByRole('dialog', { name: 'Aggiungi server MCP' }))
    type(form.getByLabelText('Nome'), 'crm')
    type(form.getByLabelText('URL'), 'https://mcp.example.com/mcp')
    type(form.getByLabelText('Chiave di servizio'), 'crm-key-0001')
    submit(form)
    const panel = await screen.findByRole('region', { name: 'crm · tool e permessi' })
    expect(sent[0]).toEqual({
      id: 'crm',
      url: 'https://mcp.example.com/mcp',
      key: 'crm-key-0001',
      on: true,
      tools: [],
      channels: [],
    })
    const boxes = within(panel).getAllByRole<HTMLInputElement>('checkbox', { name: /Abilita/ })
    expect(boxes.map(b => b.checked)).toEqual([false, false])
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it.each([
    [{ error: 'invalid', field: 'url' }, 'URL', /https/],
    [{ error: 'invalid', field: 'id' }, 'Nome', /minuscole/],
    [{ error: 'key_refused' }, 'Chiave di servizio', /rifiutato/],
  ])('keeps the form open and explains %j', async (body, label, reason) => {
    open([all], { status: 422, body })
    fireEvent.click(await screen.findByRole('button', { name: '+ Server MCP' }))
    const form = within(screen.getByRole('dialog'))
    submit(form)
    await waitFor(() =>
      expect(form.getByLabelText(label).getAttribute('aria-invalid')).toBe('true'),
    )
    expect(screen.getByRole('dialog').textContent).toMatch(reason)
  })
})

describe('refused saves', () => {
  it('says why at the key and that the previous one stays', async () => {
    open([all], { status: 422, body: { error: 'key_refused' } })
    const form = await configure('PostHog', 'Aggiorna chiave')
    type(form.getByLabelText('Chiave di servizio'), 'phx-key-0001')
    submit(form)
    const key = form.getByLabelText('Chiave di servizio')
    await waitFor(() => expect(key.getAttribute('aria-invalid')).toBe('true'))
    const panel = screen.getByRole('region', { name: /PostHog/ })
    expect(panel.textContent).toMatch(/rifiutato la chiave.*••••7f2a/)
  })

  it.each<[Answer, RegExp]>([
    [{ status: 422, body: { error: 'no_tools' } }, /nessuno dei tool/],
    [{ status: 400, body: { error: 'invalid', field: 'tools' } }, /tool/],
    ['network error', /Riprova/],
  ])('explains %j', async (answer, reason) => {
    open([all], answer)
    submit(await configure('Linear'))
    expect((await screen.findByRole('alert')).textContent).toMatch(reason)
  })
})

it('another role sees the reason and no Connector', async () => {
  open([{ status: 403, body: { error: 'org_admin_required' } }])
  expect((await screen.findByRole('alert')).textContent).toMatch(/Solo un admin org/)
  expect(screen.queryByRole('article')).toBeNull()
})
