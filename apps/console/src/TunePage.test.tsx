import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { App } from './App'

afterEach(cleanup)

type Answer = { status: number; body?: unknown } | 'network error'
const VIEW = 'POST /api/tune/view'
const SAVE = 'POST /api/tune/save'
const PATH = '/tune#ftl1.a.b'
const allowed = {
  models: ['claude-a', 'claude-b'],
  efforts: ['low', 'medium', 'high'],
  connectors: ['crm', 'linear'],
  withoutEffort: [] as string[],
}
const view = {
  settings: {
    model: { value: 'claude-b', level: 'thread' },
    effort: { value: 'low', level: 'org' },
    connectors: { value: ['crm', 'linear'], level: 'channel' },
  },
  defaults: {
    model: { value: 'claude-a', level: 'channel' },
    effort: { value: 'low', level: 'org' },
    connectors: { value: ['crm', 'linear'], level: 'channel' },
  },
  allowed,
}
const filled = { [VIEW]: { status: 200, body: view } }

function open(answers: Record<string, Answer>, path = PATH) {
  const all: Record<string, Answer> = {
    'GET /api/session': { status: 200, body: { user: { email: 'ada@example.com', name: 'Ada' } } },
    ...answers,
  }
  const bodies: [string, unknown][] = []
  const visited: string[] = []
  const fetch = (async (url: string, init?: RequestInit) => {
    const name = `${init?.method ?? 'GET'} ${url}`
    if (init?.body) bodies.push([name, JSON.parse(String(init.body))])
    const answer = all[name]
    if (!answer || answer === 'network error') throw new TypeError('Failed to fetch')
    return new Response(answer.body ? JSON.stringify(answer.body) : null, answer)
  }) as typeof globalThis.fetch
  render(<App path={path} fetch={fetch} navigate={url => void visited.push(url)} />)
  return { bodies, visited, answers: all }
}

const select = (name: string) => screen.findByRole<HTMLSelectElement>('combobox', { name })
const box = (name: string | RegExp) => screen.getByRole<HTMLInputElement>('checkbox', { name })
const save = () => fireEvent.click(screen.getByRole('button', { name: 'Salva' }))
const group = (name: string) => within(screen.getByRole('group', { name }))
const change = async (name: string, value: string) =>
  fireEvent.change(await select(name), { target: { value } })

describe('Tune page (AC2)', () => {
  it('shows each effective value and whether it is the thread’s or inherited', async () => {
    const { bodies } = open(filled)
    expect(await screen.findByRole('heading', { level: 1, name: 'Tune' })).toBeTruthy()
    expect((await select('Modello')).value).toBe('claude-b')
    expect(group('Modello').getByText('Thread')).toBeTruthy()
    const effort = await select('Effort')
    expect(effort.selectedOptions[0]?.text).toBe('Default (low)')
    expect(group('Effort').getByText('Org')).toBeTruthy()
    expect(group('Connectors').getByText('Canale')).toBeTruthy()
    expect(box(/default/i).checked).toBe(true)
    for (const name of ['crm', 'linear']) {
      expect(box(name).checked).toBe(true)
      expect(box(name).disabled).toBe(true)
    }
    expect(bodies).toEqual([[VIEW, { token: 'ftl1.a.b' }]])
  })

  it('shows a value that is no longer allowed as such', async () => {
    const settings = { ...view.settings, model: { value: 'gone', level: 'thread' } }
    open({ [VIEW]: { status: 200, body: { ...view, settings } } })
    expect((await select('Modello')).selectedOptions[0]?.text).toBe('gone (non più consentito)')
  })

  it('flags a default model that is no longer allowed while it applies', async () => {
    const model = { value: 'gone', level: 'channel' }
    const body = {
      ...view,
      settings: { ...view.settings, model },
      defaults: { ...view.defaults, model },
    }
    open({ [VIEW]: { status: 200, body } })
    const field = await select('Modello')
    expect(field.selectedOptions[0]?.text).toBe('Default (gone, non più consentito)')
    expect(field.getAttribute('aria-invalid')).toBe('true')
    await change('Modello', 'claude-a')
    expect(field.getAttribute('aria-invalid')).toBe('false')
  })

  it('says that the effort is not sent while the model takes none', async () => {
    const body = { ...view, allowed: { ...allowed, withoutEffort: ['claude-a'] } }
    open({ [VIEW]: { status: 200, body } })
    await select('Effort')
    expect(group('Effort').queryByText(/non viene inviato/)).toBeNull()
    await change('Modello', '')
    expect(group('Effort').getByText(/non viene inviato/)).toBeTruthy()
    await change('Modello', 'claude-b')
    expect(group('Effort').queryByText(/non viene inviato/)).toBeNull()
  })

  it('says when no Connector is enabled for the channel', async () => {
    const connectors = { value: [], level: 'channel' }
    const body = {
      settings: { ...view.settings, connectors },
      defaults: { ...view.defaults, connectors },
      allowed: { ...allowed, connectors: [] },
    }
    open({ [VIEW]: { status: 200, body } })
    await select('Modello')
    expect(screen.getByText(/Nessun Connector/)).toBeTruthy()
    expect(screen.queryByRole('checkbox')).toBeNull()
  })
})

describe('Tune save (AC3)', () => {
  it('sends the chosen values; a default clears the override', async () => {
    const { bodies } = open({ ...filled, [SAVE]: { status: 200, body: { status: 'sent' } } })
    await change('Modello', '')
    expect(group('Modello').getByText('Canale')).toBeTruthy()
    await change('Effort', 'high')
    fireEvent.click(box(/default/i))
    fireEvent.click(box('linear'))
    expect(group('Connectors').getByText('Thread')).toBeTruthy()
    save()
    expect((await screen.findByRole('status')).textContent).toMatch(/annotat.* nel thread/)
    expect(bodies.at(-1)).toEqual([
      SAVE,
      { token: 'ftl1.a.b', values: { model: null, effort: 'high', connectors: ['crm'] } },
    ])
  })

  it('drops the confirmation once the form changes again', async () => {
    open({ ...filled, [SAVE]: { status: 200, body: { status: 'sent' } } })
    await select('Modello')
    save()
    await screen.findByRole('status')
    await change('Effort', 'high')
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('shows the allowed values when one is refused, and keeps the form', async () => {
    const now = { ...allowed, models: ['claude-a'] }
    open({ ...filled, [SAVE]: { status: 422, body: { error: 'invalid_value', allowed: now } } })
    await select('Modello')
    save()
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('claude-a')
    expect(alert.textContent).not.toContain('claude-b')
    const model = await select('Modello')
    expect(model.getAttribute('aria-invalid')).toBe('true')
    expect((await select('Effort')).getAttribute('aria-invalid')).not.toBe('true')
    await change('Modello', 'claude-a')
    expect(model.getAttribute('aria-invalid')).not.toBe('true')
  })

  it('does not send again a Connector refused by the last save', async () => {
    const now = { ...allowed, connectors: ['linear'] }
    const { bodies } = open({
      ...filled,
      [SAVE]: { status: 422, body: { error: 'invalid_value', allowed: now } },
    })
    await select('Modello')
    fireEvent.click(box(/default/i))
    save()
    await screen.findByRole('alert')
    expect(bodies.at(-1)?.[1]).toMatchObject({ values: { connectors: ['crm', 'linear'] } })
    save()
    await waitFor(() => expect(bodies).toHaveLength(3))
    expect(bodies.at(-1)?.[1]).toMatchObject({ values: { connectors: ['linear'] } })
  })

  it.each<[string, Answer]>([
    ['unavailable', { status: 503, body: { error: 'unavailable' } }],
    ['unreachable', 'network error'],
  ])('keeps the form when the save is %s', async (_, answer) => {
    open({ ...filled, [SAVE]: answer })
    await change('Effort', 'high')
    save()
    expect((await screen.findByRole('alert')).textContent).toMatch(/non riuscito/i)
    expect((await select('Effort')).value).toBe('high')
  })
})

describe('Tune: the repository of the thread (AC6)', () => {
  const repository = {
    value: null as string | null,
    defaultRepo: 'org/web',
    allowed: ['org/web', 'org/api'],
    locked: false,
  }
  const withRepo = (over: Partial<typeof repository> = {}, saved?: Answer) => ({
    [VIEW]: { status: 200, body: { ...view, repository: { ...repository, ...over } } },
    [SAVE]: saved ?? { status: 200, body: { status: 'sent' } },
  })
  const shown = async () => (await select('Repo')).selectedOptions[0]?.text

  it('is not offered where the channel has none', async () => {
    open(filled)
    await select('Modello')
    expect(screen.queryByRole('combobox', { name: 'Repo' })).toBeNull()
  })

  it.each([
    [null, 'Default (org/web)', 'Canale'],
    ['org/api', 'org/api', 'Thread'],
    ['', 'nessuno', 'Thread'],
  ])('shows %j as %s', async (value, text, level) => {
    open(withRepo({ value }))
    expect(await shown()).toBe(text)
    expect(group('Repo').getByText(level)).toBeTruthy()
  })

  it.each([
    ['org/api', 'org/api'],
    ['nessuno', ''],
    ['Default (org/web)', null],
  ])('sends %s', async (text, repo) => {
    const { bodies } = open(withRepo({ value: 'org/web' }))
    const field = await select('Repo')
    const value = [...field.options].find(o => o.text === text)?.value
    fireEvent.change(field, { target: { value } })
    save()
    await screen.findByRole('status')
    expect(bodies.at(-1)?.[1]).toMatchObject({ values: { repo } })
  })

  it('is locked once the sandbox exists, and says how to use another', async () => {
    open(withRepo({ value: 'org/api', locked: true }))
    expect((await select('Repo')).disabled).toBe(true)
    expect(await shown()).toBe('org/api')
    expect(group('Repo').getByText(/nuovo thread/)).toBeTruthy()
  })

  it.each<[object, RegExp]>([
    [{ error: 'repository_locked', repo: 'org/web' }, /org\/web.*nuovo thread/],
    [
      { error: 'repository_refused', repo: 'org/api', problem: 'unavailable' },
      /verificare org\/api/,
    ],
    [{ error: 'invalid_value', allowed: { ...allowed, repos: ['org/web'] } }, /Repo: org\/web/],
  ])('says why a save is refused: %j', async (body, text) => {
    open(withRepo({ value: 'org/api' }, { status: 422, body }))
    await select('Repo')
    save()
    expect((await screen.findByRole('alert')).textContent).toMatch(text)
  })
})

describe('Tune access (AC4)', () => {
  const refused = { status: 403, body: { error: 'refused' } }
  const nothingShown = () => {
    expect(screen.queryByRole('combobox')).toBeNull()
    expect(screen.queryByRole('checkbox')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Salva' })).toBeNull()
  }

  it('shows nothing of the thread for a refused link', async () => {
    open({ [VIEW]: refused })
    expect((await screen.findByRole('alert')).textContent).toMatch(/Scrivi tune/)
    nothingShown()
  })

  it('hides the thread when the save is refused', async () => {
    open({ ...filled, [SAVE]: refused })
    await select('Modello')
    save()
    expect((await screen.findByRole('alert')).textContent).toMatch(/Scrivi tune/)
    nothingShown()
  })

  it.each<Answer>([{ status: 503 }, 'network error'])('says when it is unavailable', async a => {
    open({ [VIEW]: a })
    expect((await screen.findByRole('alert')).textContent).toMatch(/non disponibile/)
    nothingShown()
  })

  it('sends an unlinked requester to the account link first', async () => {
    const linkUrl = 'https://console.example/link#ftl1.c.d'
    open({ [VIEW]: { status: 409, body: { error: 'link_required', linkUrl } } })
    const link = await screen.findByRole<HTMLAnchorElement>('link', { name: /collega/i })
    expect(link.href).toBe(linkUrl)
    expect(screen.getByRole('status').textContent).toMatch(/riapri/i)
    nothingShown()
  })

  it.each([
    ['opening', { 'GET /api/session': { status: 401 } }],
    ['viewing', { [VIEW]: { status: 401 } }],
  ])('comes back to the link after a sign-in while %s', async (_, answers) => {
    const { visited } = open(answers)
    await expect.poll(() => visited).toEqual(['/sign-in?return=%2Ftune%23ftl1.a.b'])
  })
})
