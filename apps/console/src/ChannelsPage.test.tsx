import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { App } from './App'

const allowed = {
  models: ['claude-a', 'gpt-b'],
  efforts: ['low', 'medium', 'high'],
  connectors: ['linear', 'crm'],
  environments: [
    { id: 'e-1', name: 'Web' },
    { id: 'e-2', name: 'Api' },
  ],
}
const web = { level: 'org', id: 'e-1', name: 'Web', valid: true }
const eng = {
  channelId: 'C1',
  platform: 'Slack',
  defaults: { model: 'gpt-b', connectors: ['crm'] } as object,
  allowed,
  editable: true,
  staleModel: false,
  admins: [],
  allowlist: [],
}
const release = {
  channelId: '-1001',
  platform: 'Telegram',
  defaults: {},
  allowed: { ...allowed, connectors: [] },
  editable: false,
  staleModel: false,
  admins: [],
  allowlist: [],
}

type Answer = { status: number; body?: unknown } | 'network error'
const listed = (...channels: object[]): Answer => ({
  status: 200,
  body: { channels, linkable: [] },
})
const saved: Answer = { status: 200, body: { status: 'saved' } }

/** Lists answer in turn, the last one again; every save gets the same answer. */
function open(lists: Answer[], save: Answer = saved, hold?: Promise<void>) {
  const sent: unknown[] = []
  const visited: string[] = []
  const answerOf = (url: string, init?: RequestInit): Answer => {
    if (url === '/api/session')
      return { status: 200, body: { user: { email: 'ada@example.com', name: 'Ada' } } }
    if (init?.method !== 'PUT') return (lists.length > 1 ? lists.shift() : lists[0]) as Answer
    sent.push(JSON.parse(String(init.body)))
    return save
  }
  const fetch = async (url: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const answer = answerOf(String(url), init)
    if (init?.method === 'PUT') await hold
    if (answer === 'network error') throw new TypeError('Failed to fetch')
    return new Response(JSON.stringify(answer.body ?? {}), { status: answer.status })
  }
  render(<App path='/canali' fetch={fetch} navigate={url => void visited.push(url)} />)
  return { sent, visited }
}

const row = async (name: RegExp) =>
  within(await screen.findByRole('table', { name: 'Canali' })).getByRole('row', { name })
const panel = async (name: RegExp) => {
  fireEvent.click(within(await row(name)).getByRole('button'))
}
const select = (name: string) => screen.getByRole('combobox', { name }) as HTMLSelectElement
const pick = (name: string, value: string) =>
  fireEvent.change(select(name), {
    target: { value: [...select(name).options].find(o => o.text.startsWith(value))?.value },
  })
const chosen = (name: string) => select(name).selectedOptions[0]?.text
const boxes = () => screen.queryAllByRole('checkbox') as HTMLInputElement[]
const saveIt = () => fireEvent.click(screen.getByRole('button', { name: 'Salva' }))

describe('channels page', () => {
  it('lists the channels with client and Connectors, with no way to link one (AC1)', async () => {
    const none = { ...eng, channelId: 'C2', defaults: { connectors: [] } }
    open([listed(eng, none, release)])
    expect((await row(/C1/)).textContent).toMatch(/C1.*Slack.*crm.*Modifica/)
    expect((await row(/C2/)).textContent).toMatch(/Nessuno/)
    expect((await row(/-1001/)).textContent).toMatch(/Telegram.*Tutti gli abilitati.*Vedi/)
    expect(screen.getByRole('heading', { level: 1, name: 'Canali' })).toBeDefined()
    expect(screen.getByRole('link', { current: 'page' }).textContent).toBe('Canali')
    expect(screen.queryByText(/Collega canale/)).toBeNull()
  })

  it('shows the values in effect in the panel, unset fields as the org default', async () => {
    open([listed(eng)])
    await panel(/C1/)
    expect(chosen('Modello')).toBe('gpt-b')
    expect(chosen('Effort')).toMatch(/^Default org/)
    expect(boxes().map(b => b.checked)).toEqual([false, true])
  })

  it('disables the fields while saving', async () => {
    let release = () => {}
    open([listed(eng)], saved, new Promise<void>(r => (release = r)))
    await panel(/C1/)
    saveIt()
    await waitFor(() => expect(select('Modello').disabled).toBe(true))
    for (const c of [select('Effort'), ...boxes()]) expect(c.disabled).toBe(true)
    expect(screen.queryByText('Sola lettura')).toBeNull()
    release()
    await waitFor(() => expect(select('Modello').disabled).toBe(false))
  })

  it('saves the whole choice, then shows what the server has', async () => {
    const after = { ...eng, defaults: { effort: 'high', connectors: ['linear', 'crm'] } }
    const { sent } = open([listed(eng), listed(after)])
    await panel(/C1/)
    pick('Modello', 'Default org')
    pick('Effort', 'high')
    fireEvent.click(boxes()[0] as HTMLElement)
    saveIt()
    expect((await screen.findByRole('status')).textContent).toMatch(/prossima risposta/)
    expect(sent).toEqual([{ channelId: 'C1', effort: 'high', connectors: ['linear', 'crm'] }])
    expect((await row(/C1/)).textContent).toMatch(/linear, crm/)
    expect(chosen('Effort')).toBe('high')
  })

  it('tells an empty Connector list from the default (UX)', async () => {
    const empty = { ...eng, defaults: { connectors: [] } }
    const { sent } = open([listed({ ...eng, defaults: {} }), listed(empty), listed(eng)])
    await panel(/C1/)
    expect(boxes()).toEqual([])
    pick('Connectors', 'Personalizza')
    expect(boxes().map(b => b.checked)).toEqual([false, false])
    saveIt()
    await screen.findByRole('status')
    expect(chosen('Connectors')).toBe('Personalizza')
    expect(boxes().map(b => b.checked)).toEqual([false, false])
    pick('Connectors', 'Default org')
    saveIt()
    await waitFor(() => expect(sent).toHaveLength(2))
    expect(sent).toEqual([{ channelId: 'C1', connectors: [] }, { channelId: 'C1' }])
  })

  it('is read-only where the user is not admin (AC3)', async () => {
    open([listed({ ...eng, editable: false })])
    await panel(/C1/)
    expect(screen.getByText('Sola lettura')).toBeDefined()
    expect(chosen('Modello')).toBe('gpt-b')
    for (const control of [select('Modello'), select('Effort'), select('Connectors'), ...boxes()])
      expect(control.disabled).toBe(true)
    expect(screen.queryByRole('button', { name: 'Salva' })).toBeNull()
  })

  it('flags a default model that is no longer allowed', async () => {
    open([listed({ ...eng, defaults: { model: 'gone' }, staleModel: true })])
    expect((await row(/C1/)).textContent).toMatch(/Modello non disponibile/)
    await panel(/C1/)
    expect(chosen('Modello')).toMatch(/gone/)
    expect(screen.getByRole('alert').textContent).toMatch(/non risponde/)
  })
})

describe('channel environment (#162)', () => {
  const own = {
    ...eng,
    defaults: { environmentId: 'e-2' },
    environment: { level: 'channel', id: 'e-2', name: 'Api', valid: true },
  }

  it('shows the effective one with its level', async () => {
    open([listed({ ...eng, environment: web }, { ...own, channelId: 'C2' }, release)])
    const head = await screen.findByRole('columnheader', { name: 'Ambiente' })
    expect(head).toBeDefined()
    expect((await row(/C1/)).textContent).toMatch(/Web.*Org/)
    expect((await row(/C2/)).textContent).toMatch(/Api.*Canale/)
    expect((await row(/-1001/)).textContent).not.toMatch(/Web|Api/)
  })

  it('offers the valid ones and saves the choice, or its absence', async () => {
    const { sent } = open([listed({ ...eng, defaults: {}, environment: web }), listed(own)])
    await panel(/C1/)
    expect([...select('Ambiente').options].map(o => o.text)).toEqual(['Default org', 'Web', 'Api'])
    expect(chosen('Ambiente')).toBe('Default org')
    pick('Ambiente', 'Api')
    saveIt()
    await screen.findByRole('status')
    expect(chosen('Ambiente')).toBe('Api')
    pick('Ambiente', 'Default org')
    saveIt()
    await waitFor(() => expect(sent).toHaveLength(2))
    expect(sent).toEqual([{ channelId: 'C1', environmentId: 'e-2' }, { channelId: 'C1' }])
  })

  it('is kept by a save of another field', async () => {
    const { sent } = open([listed(own)])
    await panel(/C1/)
    pick('Effort', 'high')
    saveIt()
    await screen.findByRole('status')
    expect(sent).toEqual([{ channelId: 'C1', effort: 'high', environmentId: 'e-2' }])
  })

  it('flags a choice that is no longer valid', async () => {
    const environment = { level: 'channel', id: 'e-old', name: 'Old', valid: false }
    open([listed({ ...eng, defaults: { environmentId: 'e-old' }, environment })])
    expect((await row(/C1/)).textContent).toMatch(/Old.*Ambiente non valido/)
    await panel(/C1/)
    expect(chosen('Ambiente')).toBe('Old (non più disponibile)')
    expect(screen.getByRole('alert').textContent).toMatch(/ambiente.*un altro/i)
  })
})

describe('refusals and failures', () => {
  it.each<[string, Answer, RegExp]>([
    [
      'a value not allowed',
      { status: 422, body: { error: 'not_allowed', allowed: { ...allowed, models: ['only-x'] } } },
      /only-x.*low, medium, high.*linear, crm.*Web, Api/,
    ],
    ['a lost role', { status: 403, body: { error: 'channel_admin_required' } }, /admin/],
    ['an unknown channel', { status: 404, body: { error: 'unknown' } }, /non esiste più/],
    ['a failing store', { status: 503, body: { error: 'unavailable' } }, /Riprova/],
    ['a network error', 'network error', /Riprova/],
  ])('%s keeps the saved values and says why', async (_, answer, text) => {
    open([listed(eng)], answer)
    await panel(/C1/)
    pick('Effort', 'high')
    saveIt()
    expect((await screen.findByRole('alert')).textContent).toMatch(text)
    expect((await row(/C1/)).textContent).toMatch(/crm/)
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('a role lost meanwhile turns the panel read-only, on the server values', async () => {
    const lost = { status: 403, body: { error: 'channel_admin_required' } }
    open([listed(eng), listed({ ...eng, editable: false })], lost)
    await panel(/C1/)
    pick('Effort', 'high')
    saveIt()
    await screen.findByText('Sola lettura')
    expect(chosen('Effort')).toMatch(/^Default org/)
  })

  it.each<Answer>([{ status: 503 }, 'network error'])('says so when the list fails', async a => {
    open([a])
    expect((await screen.findByRole('alert')).textContent).toMatch(/Riprova/)
    expect(screen.queryByRole('table')).toBeNull()
  })

  it('leads to sign-in when the session ended', async () => {
    const { visited } = open([{ status: 401 }])
    await waitFor(() => expect(visited).toEqual(['/sign-in?return=%2Fcanali']))
  })
})

describe('repositories of a channel (AC5)', () => {
  const repos = ['org/web', 'org/api']
  const withRepos = { ...eng, defaults: { repos, defaultRepo: 'org/api' } }
  const field = () => screen.getByRole('textbox', { name: 'Repo ammessi' }) as HTMLTextAreaElement
  const type = (value: string) => fireEvent.change(field(), { target: { value } })

  it('are listed, the default marked', async () => {
    open([listed(withRepos, release)])
    expect((await row(/C1/)).textContent).toMatch(/org\/web, org\/api\*/)
    expect((await row(/-1001/)).textContent).toMatch(/—/)
    await panel(/C1/)
    expect(field().value).toBe('org/web\norg/api')
    expect(chosen('Repo di default')).toBe('org/api')
  })

  it('are saved one per line, with a default among them', async () => {
    const { sent } = open([listed({ ...eng, defaults: {} })])
    await panel(/C1/)
    type('org/web\n\n org/new \n')
    pick('Repo di default', 'org/new')
    saveIt()
    await screen.findByRole('status')
    expect(sent).toEqual([
      { channelId: 'C1', repos: ['org/web', 'org/new'], defaultRepo: 'org/new' },
    ])
  })

  it('a default taken off the list is no longer one', async () => {
    const { sent } = open([listed(withRepos)])
    await panel(/C1/)
    type('org/web')
    expect(chosen('Repo di default')).toBe('Nessuno')
    saveIt()
    await screen.findByRole('status')
    expect(sent).toEqual([{ channelId: 'C1', repos: ['org/web'] }])
  })

  it('are read-only where the user is not admin', async () => {
    open([listed({ ...withRepos, editable: false })])
    await panel(/C1/)
    expect(field().disabled).toBe(true)
    expect(select('Repo di default').disabled).toBe(true)
  })

  const installUrl = 'https://github.com/apps/x/installations/new'
  const refused = { error: 'repository_refused', repo: 'org/new' }
  it.each<{ why: string; body: object; text: RegExp; href?: string }>([
    {
      why: 'without the App',
      body: { ...refused, problem: 'app-missing', cause: 'not-installed', installUrl },
      text: /non è installata su org\/new/,
      href: installUrl,
    },
    {
      why: 'unverified',
      body: { ...refused, problem: 'unavailable' },
      text: /verificare org\/new/,
    },
    {
      why: 'malformed',
      body: { error: 'invalid_repository', repo: 'web' },
      text: /web.*owner\/name/,
    },
  ])('one $why is refused with the fix, the list kept as typed', async ({ body, text, href }) => {
    open([listed(withRepos)], { status: 422, body })
    await panel(/C1/)
    type('org/web\norg/new')
    saveIt()
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toMatch(text)
    expect(within(alert).queryByRole<HTMLAnchorElement>('link')?.href).toBe(href)
    expect(field().value).toBe('org/web\norg/new')
  })
})
