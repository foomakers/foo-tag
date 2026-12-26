import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { App } from '../../App'
import { standInDialogs } from '../fakeApi'

beforeAll(standInDialogs)
afterEach(cleanup)

const [A, B] = ['a'.repeat(40), 'b'.repeat(40)] as [string, string]
const repo = 'acme/skills'
const agents = [
  { id: 'pi', version: '1.4.0', default: true, state: 'active' },
  { id: 'claude-code', version: '2.1.358', default: false, state: 'installing' },
]
const plugin = (name: string, more: object = {}) => ({
  ...{ name, scope: 'off', errors: [], skills: [{ name: 'one' }] },
  ...more,
})
const list = {
  marketplaces: [
    {
      ...{ repo, commit: A },
      plugins: [
        plugin('pair-next', { scope: 'all', skills: [{ name: 'a' }, { name: 'b' }] }),
        plugin('release-notes', { scope: ['C1', 'C9'] }),
        plugin('data-analyst', {
          skills: [{ name: 'Query', refused: 'HTTP 400: name' }],
          errors: [{ skill: 'broken', reason: 'missing SKILL.md manifest' }],
        }),
        plugin('far', { skills: [], unsupported: 'external-source' }),
        plugin('empty', { skills: [], unsupported: 'no-skills' }),
      ],
    },
  ],
  channels: [
    { id: 'C1', name: 'product', platform: 'Slack' },
    { id: '-100', name: 'Team', platform: 'Telegram' },
  ],
}
const preview = {
  ...{ from: A, commit: B, added: ['fresh'] },
  dropped: [
    { plugin: 'release-notes', on: true },
    { plugin: 'data-analyst', on: false },
  ],
  changed: [{ plugin: 'pair-next', added: ['c'], changed: ['a'], dropped: ['b'] }],
}

type Reply = { status: number; body?: object }
const ok = (body: object = { status: 'saved' }): Reply => ({ status: 200, body })

async function open(replies: Record<string, Reply> = {}) {
  const sent: [string, unknown][] = []
  const reads: string[] = []
  const answers: Record<string, Reply> = {
    'GET /api/marketplaces': ok(list),
    'GET /api/agents': ok({ agents }),
    ...replies,
  }
  const fetch = async (url: RequestInfo | URL, init?: RequestInit) => {
    if (url === '/api/session') return Response.json({ user: { email: 'a@x.it', name: 'Ada' } })
    const route = `${init?.method ?? 'GET'} ${String(url)}`
    if (init?.body) sent.push([route, JSON.parse(String(init.body))])
    else reads.push(route)
    const { status, body } = answers[route] ?? { status: 404 }
    return Response.json(body ?? {}, { status })
  }
  render(<App path='/plugins' fetch={fetch as typeof globalThis.fetch} navigate={() => {}} />)
  await screen.findByRole('heading', { level: 1, name: 'Plugins e Agents' })
  return { sent, reads }
}
const marketplace = () => screen.findByRole('table', { name: 'Marketplace' })
const main = () => screen.getByRole('main').textContent ?? ''
const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }))
const dialog = () => screen.findByRole('dialog')
const card = (name: string) => screen.getByRole('article', { name }).textContent

describe('list (AC1, AC2)', () => {
  it('loads both sections once under one Plugins e Agents heading', async () => {
    const { reads } = await open()
    const table = await screen.findByRole('table', { name: 'Agents installati' })
    expect(within(table).getByRole('row', { name: /Claude Code/ })).toBeDefined()
    expect(within(await marketplace()).getByRole('row', { name: /acme/ })).toBeDefined()
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1)
    expect(reads.sort()).toEqual(['GET /api/agents', 'GET /api/marketplaces'])
  })

  it('shows each marketplace at its pin and each plugin with its skills and scope', async () => {
    await open()
    const row = await screen.findByRole('row', { name: /acme/ })
    expect(row.textContent).toMatch(/github\.com\/acme\/skills.*aaaaaaa/)
    expect(card('pair-next')).toMatch(/attivo.*2 skill · tutti i canali/)
    // A channel no longer linked keeps its id.
    expect(card('release-notes')).toMatch(/attivo.*1 skill · #product, C9/)
    expect(card('data-analyst')).toMatch(/spento.*1 skill/)
  })

  it('says which skills are left out and which plugins cannot be used', async () => {
    await open()
    await marketplace()
    expect(card('data-analyst')).toMatch(/broken: missing SKILL\.md manifest/)
    expect(card('data-analyst')).toMatch(/Managed Agents ha rifiutato Query: HTTP 400: name/)
    expect(card('far')).toMatch(/non supportato.*fuori dal marketplace/)
    expect(card('empty')).toMatch(/non supportato.*Nessuna skill/)
    for (const name of ['far', 'empty'])
      expect(within(screen.getByRole('article', { name })).queryByRole('button')).toBeNull()
  })

  it('is empty before the first marketplace', async () => {
    await open({ 'GET /api/marketplaces': ok({ marketplaces: [], channels: [] }) })
    expect(await screen.findByText(/Nessun marketplace/)).toBeTruthy()
  })

  it('hides both sections when marketplace access is denied', async () => {
    await open({ 'GET /api/marketplaces': { status: 403 } })
    expect((await screen.findByRole('alert')).textContent).toMatch(/Solo un admin org/)
    expect(screen.queryByRole('table')).toBeNull()
    expect(within(screen.getByRole('main')).queryByRole('button')).toBeNull()
  })

  it('keeps agent controls available when marketplaces fail to load', async () => {
    await open({ 'GET /api/marketplaces': { status: 503 } })
    expect((await screen.findByRole('alert')).textContent).toMatch(/non disponibile/)
    expect(screen.queryByRole('table', { name: 'Marketplace' })).toBeNull()
    expect(screen.queryByRole('button', { name: '+ Marketplace git' })).toBeNull()
    expect(await screen.findByRole('button', { name: 'Aggiorna Claude Code' })).toBeDefined()
  })

  it('is reachable from the navigation', async () => {
    await open()
    const link = screen.getByRole('link', { name: 'Plugins e Agents' })
    expect([link.getAttribute('href'), link.getAttribute('aria-current')]).toEqual([
      '/plugins',
      'page',
    ])
  })
})

describe('add a marketplace (AC1)', () => {
  const add = async (reply: Reply) => {
    const page = await open({ 'POST /api/marketplaces': reply })
    await marketplace()
    click('+ Marketplace git')
    fireEvent.change(await screen.findByLabelText('Repository GitHub'), { target: { value: repo } })
    click('Aggiungi')
    return page
  }

  it('sends the repository, closes and says that its plugins are off', async () => {
    const { sent } = await add(ok({ status: 'saved', repo, commit: A }))
    expect((await screen.findByRole('status')).textContent).toMatch(/aaaaaaa.*plugin sono spenti/)
    expect(sent).toEqual([['POST /api/marketplaces', { repo }]])
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it.each([
    ['no_manifest', /\.claude-plugin\/marketplace\.json/],
    ['invalid_manifest', /manifest non è valido/],
    ['no_app', /GitHub App/],
    ['already_added', /già/],
    ['unavailable', /GitHub non risponde/],
    ['invalid', /owner\/nome/],
    ['too_large', /troppo grande/],
    ['org_admin_required', /Solo un admin org/],
    ['other', /Riprova/],
  ])('stays open on %s, with the reason', async (error, text) => {
    await add({ status: 422, body: { error } })
    expect((await within(await dialog()).findByRole('alert')).textContent).toMatch(text)
    expect(screen.getByLabelText<HTMLInputElement>('Repository GitHub').value).toBe(repo)
  })

  it('links the installation when the App cannot reach the repository', async () => {
    const installUrl = 'https://github.com/apps/tag/installations/new'
    await add({ status: 422, body: { error: 'app_missing', cause: 'not-installed', installUrl } })
    const link = await within(await dialog()).findByRole('link')
    expect(link.getAttribute('href')).toBe(installUrl)
    expect((await dialog()).textContent).toMatch(/non è installata su acme\/skills/)
  })
})

describe('scope of a plugin (AC2)', () => {
  it.each([
    ['Attiva data-analyst', 'all', [], 'all'],
    ['Attiva data-analyst', 'channels', ['#product', 'Team'], ['C1', '-100']],
    ['Modifica pair-next', 'off', [], 'off'],
  ] as const)('%s, %s %j', async (button, choice, channels, scope) => {
    const { sent } = await open({ 'PUT /api/marketplaces/plugins': ok() })
    await marketplace()
    click(button)
    fireEvent.change(await screen.findByRole('combobox', { name: 'Attivazione' }), {
      target: { value: choice },
    })
    for (const name of channels) fireEvent.click(screen.getByRole('checkbox', { name }))
    click('Salva')
    expect((await screen.findByRole('status')).textContent).toMatch(/prossime sandbox/)
    const name = button.split(' ')[1]
    expect(sent).toEqual([['PUT /api/marketplaces/plugins', { repo, plugin: name, scope }]])
  })

  it('opens at the saved scope and asks for at least one channel', async () => {
    const { sent } = await open()
    await marketplace()
    click('Modifica release-notes')
    const product = await screen.findByRole<HTMLInputElement>('checkbox', { name: '#product' })
    expect(product.checked).toBe(true)
    fireEvent.click(product)
    fireEvent.click(screen.getByRole('checkbox', { name: 'C9' }))
    click('Salva')
    expect((await within(await dialog()).findByRole('alert')).textContent).toMatch(
      /almeno un canale/,
    )
    expect(sent).toEqual([])
  })

  it('keeps the choice when the server refuses it', async () => {
    const refused = { status: 422, body: { error: 'unknown_channel' } }
    await open({ 'PUT /api/marketplaces/plugins': refused })
    await marketplace()
    click('Modifica release-notes')
    click('Salva')
    expect((await within(await dialog()).findByRole('alert')).textContent).toMatch(
      /non è più collegato/,
    )
  })
})

describe('update (AC4)', () => {
  const PREVIEW = 'POST /api/marketplaces/preview'
  const PIN = 'PUT /api/marketplaces/pin'

  it('shows what changes, plugins that go off first, and pins only on confirm', async () => {
    const { sent } = await open({ [PREVIEW]: ok(preview), [PIN]: ok({ repo, commit: B }) })
    await marketplace()
    click('Aggiorna github.com/acme/skills')
    const text = (await screen.findByText(/release-notes.*verrà spento/)).closest(
      'dialog',
    )?.textContent
    expect(text).toMatch(/aaaaaaa.*bbbbbbb/)
    expect(text).toMatch(/release-notes.*data-analyst.*fresh.*pair-next/)
    expect(text).toMatch(/nuove: c.*modificate: a.*rimosse: b/)
    expect(sent).toEqual([[PREVIEW, { repo }]])
    click('Fissa bbbbbbb')
    expect((await screen.findByRole('status')).textContent).toMatch(/bbbbbbb.*prossime sandbox/)
    expect(sent.at(-1)).toEqual([PIN, { repo, from: A, commit: B }])
  })

  it('compares a typed commit', async () => {
    const { sent } = await open({ [PREVIEW]: ok(preview) })
    await marketplace()
    click('Aggiorna github.com/acme/skills')
    await screen.findByRole('button', { name: 'Fissa bbbbbbb' })
    fireEvent.change(screen.getByLabelText('Commit'), { target: { value: ` ${B} ` } })
    // What is on screen is no longer what would be pinned.
    expect(screen.queryByRole('button', { name: /Fissa/ })).toBeNull()
    click('Confronta')
    await screen.findByRole('button', { name: 'Fissa bbbbbbb' })
    expect(sent.at(-1)).toEqual([PREVIEW, { repo, commit: B }])
  })

  it('has nothing to pin at the same commit', async () => {
    const same = { from: A, commit: A, added: [], dropped: [], changed: [] }
    await open({ [PREVIEW]: ok(same) })
    await marketplace()
    click('Aggiorna github.com/acme/skills')
    expect(await screen.findByText(/già a questo commit/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Fissa/ })).toBeNull()
  })

  it.each([
    [PREVIEW, 'unknown_commit', /non è nel branch di default/],
    [PIN, 'changed_meanwhile', /cambiato nel frattempo/],
  ])('%s refused with %s says why', async (route, error, text) => {
    await open({ [PREVIEW]: ok(preview), [route]: { status: 422, body: { error } } })
    await marketplace()
    click('Aggiorna github.com/acme/skills')
    if (route === PIN) fireEvent.click(await screen.findByRole('button', { name: /Fissa/ }))
    await waitFor(async () =>
      expect(within(await dialog()).getByRole('alert').textContent).toMatch(text),
    )
    expect(main()).toContain('aaaaaaa')
  })
})
