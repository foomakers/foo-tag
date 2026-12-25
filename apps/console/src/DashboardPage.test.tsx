import { cleanup, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { App } from './App'

afterEach(cleanup)

const user = { email: 'ada@example.com', name: 'Ada Rossi' }
const ok = <T,>(value: T) => ({ available: true, value })
const missing = { available: false }
const slackThread = {
  channelId: 'C1',
  threadTs: '1798106520.000100',
  platform: 'Slack',
  repo: 'learnn/website',
  sandbox: 'docker-pi',
  state: 'running',
  lastActivityAt: '2026-12-24T09:42:00.000Z',
}
const threads = [
  slackThread,
  {
    ...slackThread,
    channelId: 'C2',
    threadTs: '1798099200.000200',
    sandbox: 'managed-agents',
    state: 'blocked',
  },
  { channelId: '-1001', threadTs: '17', platform: 'Telegram', state: 'queued' },
]
const alerts = [
  { kind: 'cap', provider: 'anthropic', reached: false, spentUsd: 123, capUsd: 150 },
  { kind: 'cap', provider: 'openai', reached: true },
  { kind: 'connector', connector: 'mcp:linear', reason: 'revoked' },
  { kind: 'blocked', limit: 'run', channelId: 'C2', threadTs: '1798099200.000200' },
  { kind: 'blocked', limit: 'day' },
  {
    kind: 'operation',
    type: 'crm.create',
    state: 'uncertain',
    at: '2026-12-24T09:00:00.000Z',
    channelId: 'C2',
    threadTs: '1798099200.000200',
  },
  { kind: 'operation', type: 'save', state: 'failed', at: '2026-12-24T08:00:00.000Z' },
]
const filled = {
  status: { state: 'operational', clients: ['Slack', 'Telegram'], down: [] as string[] },
  work: { scope: 'all', threads: ok(threads) as object },
  costs: ok({
    month: '2026-12',
    providers: [
      { provider: 'anthropic', usedUsd: 123, capUsd: 150 },
      { provider: 'openai', usedUsd: 0 },
      { provider: 'openrouter', usedUsd: 1234.5 },
    ],
  }) as object,
  alerts: ok(alerts) as object,
}

async function open(dashboard: object | number | 'network error' = filled) {
  const calls: string[] = []
  const fetch = async (url: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    calls.push(`${init?.method ?? 'GET'} ${String(url)}`)
    if (String(url) === '/api/session') return Response.json({ user })
    if (dashboard === 'network error') throw new TypeError('Failed to fetch')
    if (typeof dashboard === 'number') return Response.json({}, { status: dashboard })
    return Response.json(dashboard)
  }
  const visited: string[] = []
  render(<App path='/dashboard' fetch={fetch} navigate={url => void visited.push(url)} />)
  await screen.findByRole('heading', { level: 1, name: 'Dashboard' })
  return { calls, visited }
}
const text = (element: Element) => element.textContent?.replace(/\s+/g, ' ').trim()
/** The card headed `name`. */
const card = async (name: string) => (await screen.findByRole('region', { name })) as HTMLElement
const stat = async (label: string) => {
  const term = (await screen.findAllByRole('term')).find(t => t.textContent === label)
  return within(term?.parentElement as HTMLElement)
    .getAllByRole('definition')
    .map(text)
}
const rows = async () =>
  within(await screen.findByRole('table', { name: 'Lavoro nei thread' }))
    .getAllByRole('row')
    .slice(1)
    .map(row => [...row.children].map(text))

describe('dashboard page (AC2)', () => {
  it('sums up service, threads, cost and errors', async () => {
    await open()
    expect(await stat('Servizio')).toEqual(['Operativo', 'Slack e Telegram'])
    expect(await stat('Thread attivi')).toEqual(['3', "Tutta l'organizzazione"])
    expect(await stat('Costo del mese')).toEqual(['1.357,50 USD', 'Dicembre 2026'])
    expect(await stat('Errori 24 ore')).toEqual(['2', '1 da controllare'])
  })

  it('lists the threads with sandbox, repository, last activity in Rome and state', async () => {
    await open()
    expect(await rows()).toEqual([
      [
        'C1 · Slack Thread del 24 dic, 11:02',
        'pi · Docker',
        'learnn/website',
        '24 dic, 10:42',
        'In corso',
      ],
      [
        'C2 · Slack Thread del 24 dic, 09:00',
        'Managed Agents',
        'learnn/website',
        '24 dic, 10:42',
        'Bloccato',
      ],
      ['-1001 · Telegram Thread 17', 'Nessuna', '—', '—', 'In coda'],
    ])
  })

  it('shows the spend per provider, with a bar only against a cap', async () => {
    await open()
    const costs = within(await card('Spesa per provider'))
    const [bar, ...others] = costs.getAllByRole('meter')
    expect(others).toEqual([])
    expect(bar?.getAttribute('aria-label') ?? '').toBe('Anthropic')
    expect(bar?.getAttribute('aria-valuetext')).toBe('123,00 / 150,00 USD')
    expect(costs.getByText('0,00 USD · senza tetto')).toBeDefined()
    expect(costs.getByText('1.234,50 USD · senza tetto')).toBeDefined()
    expect(costs.getByText('OpenRouter')).toBeDefined()
  })

  it('explains every alert', async () => {
    await open()
    const items = within(await card('Avvisi'))
      .getAllByRole('listitem')
      .map(text)
    expect(items).toEqual([
      "Anthropic · soglia dell'80% Avviso registrato a 123,00 USD su 150,00 USD",
      'OpenAI · tetto raggiunto Le richieste sono rifiutate fino al mese prossimo',
      'linear non disponibile La chiave è stata revocata',
      'Run bloccato · C2 Limite di budget per run raggiunto',
      'Run bloccati Limite di budget del giorno raggiunto',
      'Scrittura da controllare · C2 crm.create, 24 dic, 10:00',
      'Scrittura non riuscita save, 24 dic, 09:00',
    ])
  })

  it('shows the work above the costs, and no control', async () => {
    await open()
    const work = await screen.findByRole('table', { name: 'Lavoro nei thread' })
    const after = work.compareDocumentPosition(await card('Spesa per provider'))
    expect(after & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    const main = within(screen.getByRole('main'))
    for (const role of ['button', 'combobox', 'textbox', 'checkbox'])
      expect(main.queryAllByRole(role)).toEqual([])
  })

  it('loads once', async () => {
    const { calls } = await open()
    await rows()
    expect(calls).toEqual(['GET /api/session', 'GET /api/dashboard'])
  })
})

describe('dashboard page: empty and unavailable', () => {
  it('names the client that does not answer', async () => {
    const down = (names: string[]) => ({ state: 'degraded', clients: ['Slack'], down: names })
    await open({ ...filled, status: down(['Telegram']) })
    expect(await stat('Servizio')).toEqual(['Degradato', 'Telegram non risponde'])
    cleanup()
    await open({ ...filled, status: down(['Telegram', 'storage']) })
    expect(await stat('Servizio')).toEqual(['Degradato', "Telegram e l'archivio non rispondono"])
  })

  it('says there is nothing to show', async () => {
    const costs = ok({ month: '2026-12', providers: [] })
    await open({ ...filled, work: { scope: 'own', threads: ok([]) }, costs, alerts: ok([]) })
    expect(await stat('Thread attivi')).toEqual(['0', 'Con tuoi interventi'])
    expect(await stat('Costo del mese')).toEqual(['0,00 USD', 'Dicembre 2026'])
    expect(await stat('Errori 24 ore')).toEqual(['0', 'Nessun errore'])
    expect(text(await card('Lavoro nei thread'))).toContain('Nessun lavoro in corso')
    expect(text(await card('Spesa per provider'))).toContain('Nessuna spesa')
    expect(text(await card('Avvisi'))).toContain('Nessun avviso')
    expect(screen.queryByRole('table')).toBeNull()
  })

  it('tells an unlinked user how to see their threads, not that there is no work', async () => {
    await open({ ...filled, work: { scope: 'unlinked', threads: ok([]) } })
    const work = text(await card('Lavoro nei thread'))
    expect(work).toContain('Account chat non collegato')
    expect(work).toContain('Scrivi link al bot')
    expect(work).not.toContain('Nessun lavoro')
  })

  it.each([
    { part: { costs: missing }, name: 'Spesa per provider', label: 'Costo del mese' },
    { part: { alerts: missing }, name: 'Avvisi', label: 'Errori 24 ore' },
    {
      part: { work: { scope: 'all', threads: missing } },
      name: 'Lavoro nei thread',
      label: 'Thread attivi',
    },
  ])('marks only $name as not available', async ({ part, name, label }) => {
    await open({ ...filled, ...part })
    for (const card_ of ['Lavoro nei thread', 'Spesa per provider', 'Avvisi']) {
      const content = text(await card(card_)) ?? ''
      expect(content.includes('Non disponibile.')).toBe(card_ === name)
    }
    expect(await stat(label)).toEqual(['N/D', 'Non disponibile'])
  })

  it.each([503, 'network error'] as const)('says so when the read fails (%s)', async answer => {
    await open(answer)
    expect(text(await screen.findByRole('alert'))).toContain('Dashboard non disponibile')
    expect(screen.queryByRole('term')).toBeNull()
  })

  it('goes to sign-in when the session ended', async () => {
    const { visited } = await open(401)
    await expect.poll(() => visited).toEqual(['/sign-in?return=%2Fdashboard'])
  })
})
