import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { App } from '../App'
import { standInDialogs, type Answer } from '../pages/fakeApi'

beforeAll(standInDialogs)
afterEach(cleanup)

const eng = {
  channelId: 'C1',
  name: 'eng',
  platform: 'Slack',
  defaults: {},
  allowed: { models: [], efforts: [], connectors: [], environments: [] },
  editable: true,
  staleModel: false,
  admins: [{ id: 'U2', name: 'Bob' }],
  allowlist: [{ id: 'U3', name: 'Eve' }, { id: 'U9' }],
}
const release = { ...eng, channelId: '-1001', name: 'Release', platform: 'Telegram' }
const linked = { ...eng, channelId: 'C2', name: 'new', admins: [], allowlist: [] }
const both = ['slack', 'telegram']
const listed = (channels: object[], linkable = both): Answer => ({
  status: 200,
  body: { channels, linkable },
})

/** Lists answer in turn, the last one again; `answers` by route. */
function open(lists: Answer[], answers: Record<string, Answer | Promise<Answer>> = {}) {
  const sent: [string, unknown][] = []
  const fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input)
    const reply = (answer: Answer | undefined) => {
      if (!answer || answer === 'network error') throw new TypeError('Failed to fetch')
      return new Response(JSON.stringify(answer.body ?? {}), { status: answer.status })
    }
    if (url === '/api/session') return reply({ status: 200, body: { user: { name: 'Ada' } } })
    if (!init?.method) return reply(lists.length > 1 ? lists.shift() : lists[0])
    sent.push([`${init.method} ${url}`, JSON.parse(String(init.body))])
    return reply(await answers[url])
  }
  render(<App path='/canali' fetch={fetch} navigate={() => {}} />)
  return { sent }
}

const press = (name: string | RegExp, scope: Pick<typeof screen, 'getByRole'> = screen) =>
  fireEvent.click(scope.getByRole('button', { name }))
const type = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } })

describe('link a channel (AC1)', () => {
  const LOOKUP = '/api/channels/lookup'
  const LINK = '/api/channels/link'
  const found: Answer = { status: 200, body: { name: 'new' } }
  const start = async () => {
    fireEvent.click(await screen.findByRole('button', { name: '+ Collega canale' }))
    return within(screen.getByRole('dialog', { name: 'Collega canale' }))
  }

  it('shows the name before linking, then opens the new channel with nobody allowed', async () => {
    const done: Answer = { status: 200, body: { status: 'linked', name: 'new' } }
    const { sent } = open([listed([eng]), listed([eng, linked])], { [LOOKUP]: found, [LINK]: done })
    const dialog = await start()
    expect(dialog.queryByRole('button', { name: /Conferma/ })).toBeNull()
    type('ID canale', ' C2 ')
    press('Verifica nome', dialog)
    expect((await dialog.findByRole('status')).textContent).toBe('Slack · #new')
    press('Conferma collegamento', dialog)
    const notice = await screen.findByText(/#new collegato/)
    expect(notice.textContent).toMatch(/60 secondi/)
    expect(screen.queryByRole('dialog')).toBeNull()
    const access = within(screen.getByRole('region', { name: 'Accessi' }))
    expect(access.getByText(/Lista vuota/)).toBeDefined()
    const channel = { client: 'slack', channelId: 'C2' }
    expect(sent).toEqual([
      [`POST ${LOOKUP}`, channel],
      [`POST ${LINK}`, channel],
    ])
  })

  it('asks for the name again when client or id change', async () => {
    const { sent } = open([listed([])], { [LOOKUP]: found })
    const dialog = await start()
    type('ID canale', 'C2')
    press('Verifica nome', dialog)
    await dialog.findByRole('status')
    fireEvent.change(dialog.getByRole('combobox', { name: 'Client' }), {
      target: { value: 'telegram' },
    })
    expect(dialog.queryByRole('status')).toBeNull()
    type('ID canale', '-1001')
    press('Verifica nome', dialog)
    expect((await dialog.findByRole('status')).textContent).toBe('Telegram · new')
    type('ID canale', '-1002')
    expect(dialog.queryByRole('button', { name: /Conferma/ })).toBeNull()
    expect(sent.at(-1)?.[1]).toEqual({ client: 'telegram', channelId: '-1001' })
  })

  it.each<[string, Answer, string, string]>([
    ['name', found, 'ID canale', 'C3'],
    ['name', found, 'Client', 'telegram'],
    ['refusal', { status: 422, body: { error: 'bad_id' } }, 'ID canale', 'C3'],
  ])('drops a late %s when the channel changed meanwhile', async (_, answer, field, value) => {
    let arrive = (_: Answer) => {}
    open([listed([])], { [LOOKUP]: new Promise<Answer>(resolve => (arrive = resolve)) })
    const dialog = await start()
    const verify = dialog.getByRole('button', { name: 'Verifica nome' })
    type('ID canale', 'C2')
    press('Verifica nome', dialog)
    expect(verify.getAttribute('aria-disabled')).toBe('true')
    fireEvent.change(dialog.getByLabelText(field), { target: { value } })
    arrive(answer)
    await waitFor(() => expect(verify.getAttribute('aria-disabled')).toBe('false'))
    expect(dialog.queryByRole('status')).toBeNull()
    expect(dialog.queryByRole('alert')).toBeNull()
    expect(dialog.queryByRole('button', { name: /Conferma/ })).toBeNull()
  })

  it.each<[string, Answer, RegExp]>([
    ['a bad id', { status: 422, body: { error: 'bad_id' } }, /ID non valido/],
    ['an unknown channel', { status: 404, body: { error: 'unknown_channel' } }, /non trovato/],
    ['a bot outside', { status: 422, body: { error: 'not_member' } }, /invita/],
    ['a silent client', { status: 422, body: { error: 'unreachable' } }, /non risponde/],
    [
      'a missing scope',
      { status: 422, body: { error: 'missing_scope', scope: 'groups:read' } },
      /groups:read/,
    ],
    ['a linked channel', { status: 409, body: { error: 'already_linked' } }, /già collegato/],
    ['a lost role', { status: 403, body: { error: 'org_admin_required' } }, /admin org/],
    ['a failing store', { status: 503, body: { error: 'unavailable' } }, /Riprova/],
    ['a network error', 'network error', /Riprova/],
  ])('says why %s is refused, at both steps', async (_, answer, text) => {
    const answers: Record<string, Answer> = { [LOOKUP]: answer, [LINK]: answer }
    open([listed([])], answers)
    const dialog = await start()
    type('ID canale', 'C2')
    press('Verifica nome', dialog)
    expect((await dialog.findByRole('alert')).textContent).toMatch(text)
    answers[LOOKUP] = found
    press('Verifica nome', dialog)
    await dialog.findByRole('status')
    expect(dialog.queryByRole('alert')).toBeNull()
    press('Conferma collegamento', dialog)
    expect((await dialog.findByRole('alert')).textContent).toMatch(text)
  })

  it('offers only the clients the service runs, and nothing to who is not org admin', async () => {
    open([listed([], ['telegram'])])
    const dialog = await start()
    const client = dialog.getByRole('combobox', { name: 'Client' }) as HTMLSelectElement
    expect([...client.options].map(o => o.text)).toEqual(['Telegram'])
    press('Annulla', dialog)
    expect(screen.queryByRole('dialog')).toBeNull()
    cleanup()
    open([listed([eng], [])])
    await screen.findByRole('table', { name: 'Canali' })
    expect(screen.queryByRole('button', { name: /Collega/ })).toBeNull()
  })
})

describe('channel access (AC2, AC3)', () => {
  const ACCESS = '/api/channels/access'
  const applied: Answer = { status: 200, body: { status: 'applied' } }
  const panel = async (name: RegExp) => {
    fireEvent.click(await screen.findByRole('button', { name }))
    return within(screen.getByRole('region', { name: 'Accessi' }))
  }
  const names = (scope: ReturnType<typeof within>, list: string) =>
    within(scope.getByRole('list', { name: list }))
      .getAllByRole('listitem')
      .map(li => li.firstChild?.textContent)

  it('names the channel, and tells admins from allowed users', async () => {
    open([listed([eng])])
    const access = await panel(/Modifica #eng/)
    expect(screen.getByRole('table', { name: 'Canali' }).textContent).toMatch(/#eng.*C1/)
    expect(names(access, 'Amministratori')).toEqual(['Bob (U2)'])
    expect(names(access, 'Utenti ammessi')).toEqual(['Eve (U3)', 'U9'])
    expect(access.getByRole('link', { name: 'Gestisci i ruoli' }).getAttribute('href')).toBe(
      '/utenti',
    )
  })

  it('adds a user by chat id, then shows what the server has', async () => {
    const after = { ...eng, allowlist: [{ id: 'U5' }] }
    const { sent } = open([listed([eng]), listed([after])], { [ACCESS]: applied })
    const access = await panel(/Modifica #eng/)
    type('ID utente Slack', ' U5 ')
    press('Aggiungi alla lista', access)
    expect((await screen.findByText(/U5 aggiunto/)).textContent).toMatch(/prossimo messaggio/)
    expect(names(access, 'Utenti ammessi')).toEqual(['U5'])
    expect((screen.getByLabelText('ID utente Slack') as HTMLInputElement).value).toBe('')
    expect(sent).toEqual([[`PUT ${ACCESS}`, { channelId: 'C1', userId: 'U5', action: 'add' }]])
  })

  it('removes a user, keeping the keyboard focus in the section', async () => {
    const after = { ...eng, allowlist: [] }
    const { sent } = open([listed([eng]), listed([after])], { [ACCESS]: applied })
    const access = await panel(/Modifica #eng/)
    press('Rimuovi Eve (U3)', access)
    expect(await screen.findByText(/U3 rimosso/)).toBeDefined()
    expect(sent).toEqual([[`PUT ${ACCESS}`, { channelId: 'C1', userId: 'U3', action: 'remove' }]])
    expect(access.getByText(/Lista vuota/)).toBeDefined()
    await waitFor(() => expect(document.activeElement?.textContent).toBe('Utenti ammessi'))
  })

  it.each<[string, Answer, RegExp]>([
    ['a wrong id', { status: 422, body: { error: 'invalid_user' } }, /non valido per Slack/],
    ['a lost role', { status: 403, body: { error: 'channel_admin_required' } }, /admin/],
    ['an unknown channel', { status: 404, body: { error: 'unknown' } }, /non esiste più/],
    ['a failing store', { status: 503 }, /Riprova/],
    ['a network error', 'network error', /Riprova/],
  ])('%s keeps the list and what was typed, and says why', async (_, answer, text) => {
    open([listed([eng])], { [ACCESS]: answer })
    const access = await panel(/Modifica #eng/)
    type('ID utente Slack', 'U5')
    press('Aggiungi alla lista', access)
    expect((await screen.findByRole('alert')).textContent).toMatch(text)
    expect(names(access, 'Utenti ammessi')).toEqual(['Eve (U3)', 'U9'])
    expect((screen.getByLabelText('ID utente Slack') as HTMLInputElement).value).toBe('U5')
  })

  it('is read-only where the user is not admin', async () => {
    open([listed([{ ...release, editable: false }], [])])
    const access = await panel(/Vedi Release/)
    expect(names(access, 'Utenti ammessi')).toEqual(['Eve (U3)', 'U9'])
    expect(access.queryAllByRole('button')).toEqual([])
    expect(access.queryByRole('textbox')).toBeNull()
    expect(access.queryByRole('link')).toBeNull()
  })
})
