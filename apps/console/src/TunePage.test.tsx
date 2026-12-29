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
  environments: [
    { id: 'e-1', name: 'Web' },
    { id: 'e-2', name: 'Api' },
  ],
}
const web = { level: 'org', id: 'e-1', name: 'Web', valid: true }
const view = {
  settings: {
    model: { value: 'claude-b', level: 'thread' },
    effort: { value: 'low', level: 'org' },
    connectors: { value: ['crm', 'linear'], level: 'channel' },
    environment: web,
  },
  defaults: {
    model: { value: 'claude-a', level: 'channel' },
    effort: { value: 'low', level: 'org' },
    connectors: { value: ['crm', 'linear'], level: 'channel' },
    environment: web,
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
      {
        token: 'ftl1.a.b',
        values: { model: null, effort: 'high', connectors: ['crm'], environmentId: null },
      },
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

describe('Tune environment (#162)', () => {
  const settings = (environment?: object) => ({ ...view.settings, environment })
  const sent = { status: 200, body: { status: 'sent' } }

  it('shows the effective one with its level and offers the valid ones', async () => {
    open(filled)
    const field = await select('Ambiente')
    expect([...field.options].map(o => o.text)).toEqual(['Default (Web)', 'Web', 'Api'])
    expect(field.value).toBe('')
    expect(group('Ambiente').getByText('Org')).toBeTruthy()
    expect(group('Ambiente').getByText(/modello ed effort dell’ambiente/)).toBeTruthy()
  })

  it('sends the choice, and clears it with the default', async () => {
    const own = { level: 'thread', id: 'e-2', name: 'Api', valid: true }
    const body = { ...view, settings: settings(own) }
    const { bodies } = open({ [VIEW]: { status: 200, body }, [SAVE]: sent })
    expect((await select('Ambiente')).value).toBe('e-2')
    expect(group('Ambiente').getByText('Thread')).toBeTruthy()
    save()
    await screen.findByRole('status')
    await change('Ambiente', '')
    expect(group('Ambiente').getByText('Org')).toBeTruthy()
    save()
    await waitFor(() => expect(bodies).toHaveLength(3))
    const ids = bodies.slice(1).map(b => (b[1] as { values: object }).values)
    expect(ids).toMatchObject([{ environmentId: 'e-2' }, { environmentId: null }])
  })

  it('flags a choice, or a default, that is no longer valid', async () => {
    const old = { id: 'e-old', name: 'Old', valid: false }
    const body = {
      ...view,
      settings: settings({ ...old, level: 'thread' }),
      defaults: { ...view.defaults, environment: { ...old, level: 'channel' } },
    }
    open({ [VIEW]: { status: 200, body } })
    const field = await select('Ambiente')
    expect(field.selectedOptions[0]?.text).toBe('Old (non più consentito)')
    expect(field.getAttribute('aria-invalid')).toBe('true')
    await change('Ambiente', '')
    expect(field.selectedOptions[0]?.text).toBe('Default (Old, non più consentito)')
    expect(field.getAttribute('aria-invalid')).toBe('true')
    await change('Ambiente', 'e-1')
    expect(field.getAttribute('aria-invalid')).toBe('false')
  })

  it('says when no level chose one', async () => {
    const none = { ...view.defaults, environment: undefined }
    open({ [VIEW]: { status: 200, body: { ...view, settings: settings(), defaults: none } } })
    expect((await select('Ambiente')).selectedOptions[0]?.text).toBe('Default (nessuno)')
  })

  it('names the ones allowed when the save is refused', async () => {
    const now = { ...allowed, environments: [{ id: 'e-1', name: 'Web' }] }
    const own = { level: 'thread', id: 'e-2', name: 'Api', valid: true }
    open({
      [VIEW]: { status: 200, body: { ...view, settings: settings(own) } },
      [SAVE]: { status: 422, body: { error: 'invalid_value', allowed: now } },
    })
    await select('Ambiente')
    save()
    expect((await screen.findByRole('alert')).textContent).toMatch(/Ambienti: Web\./)
    const field = await select('Ambiente')
    expect(field.selectedOptions[0]?.text).toBe('Api (non più consentito)')
    expect(field.getAttribute('aria-invalid')).toBe('true')
  })
})

describe('Tune once a sandbox exists (#163)', () => {
  const repository = {
    ...{ value: 'org/web', defaultRepo: 'org/web', allowed: ['org/web'], locked: true },
  }
  const environment = { level: 'thread', id: 'e-1', name: 'Web', valid: true }
  const sent = { status: 200, body: { status: 'sent' } }
  const panel = async () => within(await screen.findByRole('region', { name: /Sandbox creata/ }))
  const fixed = async (name: string) => {
    const field = (await panel()).getByRole<HTMLSelectElement>('combobox', { name })
    return [field.disabled, field.selectedOptions[0]?.text]
  }

  it('on Managed Agents fixes repository, environment, model and effort', async () => {
    const settings = {
      ...{ ...view.settings, environment },
      model: { value: 'claude-gone', level: 'thread' },
      effort: { level: 'thread' },
    }
    const locked = { agent: 'managed-agents', environment: 'Web', model: 'claude-gone' }
    const body = { ...view, settings, repository, locked: { ...locked, effort: null } }
    const { bodies } = open({ [VIEW]: { status: 200, body }, [SAVE]: sent })
    expect(await fixed('Repo')).toEqual([true, 'org/web'])
    expect(await fixed('Ambiente')).toEqual([true, 'Web'])
    expect(await fixed('Modello')).toEqual([true, 'claude-gone'])
    expect(await fixed('Effort')).toEqual([true, 'default del provider'])
    expect((await panel()).getByText('Bloccato')).toBeTruthy()
    expect((await panel()).getByText(/nuovo thread/)).toBeTruthy()
    // Only the Connectors are left to change, and saving them repeats the fixed values.
    expect(screen.getAllByRole('combobox')).toHaveLength(4)
    fireEvent.click(box(/default/i))
    save()
    await screen.findByRole('status')
    expect(bodies.at(-1)?.[1]).toMatchObject({
      values: { model: 'claude-gone', effort: null, environmentId: 'e-1' },
    })
  })

  it.each<[string, RegExp]>([
    ['pi', /pi/],
    ['claude-code', /Claude Code/],
  ])(
    'on %s fixes repository and environment: model and effort can change',
    async (agent, label) => {
      const locked = { agent, environment: 'Web' }
      const settings = { ...view.settings, environment }
      const body = { ...view, settings, repository, locked }
      const { bodies } = open({ [VIEW]: { status: 200, body }, [SAVE]: sent })
      expect(await fixed('Repo')).toEqual([true, 'org/web'])
      expect(await fixed('Ambiente')).toEqual([true, 'Web'])
      expect((await panel()).queryByRole('combobox', { name: 'Modello' })).toBeNull()
      expect((await select('Modello')).disabled).toBe(false)
      expect((await select('Effort')).disabled).toBe(false)
      await change('Modello', 'claude-a')
      await change('Effort', 'high')
      save()
      await screen.findByRole('status')
      expect(bodies.at(-1)?.[1]).toMatchObject({
        values: { model: 'claude-a', effort: 'high', environmentId: 'e-1' },
      })
      expect((await panel()).getByText(label)).toBeTruthy()
      expect((await panel()).getByText(/prossima esecuzione/)).toBeTruthy()
    },
  )

  it('says what is fixed when the sandbox started after the page was opened', async () => {
    const locked = {
      ...{ agent: 'managed-agents', environment: 'Web', model: 'claude-a', effort: 'high' },
    }
    open({ ...filled, [SAVE]: { status: 422, body: { error: 'sandbox_locked', locked } } })
    await select('Modello')
    save()
    const alert = (await screen.findByRole('alert')).textContent
    expect(alert).toMatch(/ambiente Web, modello claude-a, effort high.*nuovo thread/)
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
