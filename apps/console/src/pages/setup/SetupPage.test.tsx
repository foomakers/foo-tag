import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { App } from '../../App'
import type { Answer } from '../fakeApi'

afterEach(cleanup)

const SCOPES = ['app_mentions:read', 'chat:write']
const manifest = JSON.stringify({ oauth_config: { scopes: { bot: SCOPES } } })
const manifestUrl = `https://api.slack.com/apps?${new URLSearchParams({ new_app: '1', manifest_json: manifest })}`
const bot = { source: 'console', botName: 'FooTag' }
const state = (over: object = {}): Answer => ({
  status: 200,
  body: { slack: null, telegram: false, provider: null, next: 'slack', manifestUrl, ...over },
})
const fresh = state()
const slackDone = state({ slack: bot, next: 'provider' })
const complete = state({ slack: bot, provider: 'anthropic', next: null })

const provider = (id: string, over: object = {}) => ({
  ...{ id, key: null, on: false, models: [], capUsd: null },
  ...over,
})
const providers = (...list: object[]): Answer => ({
  status: 200,
  body: { defaultModel: '', providers: list, subscriptions: [] },
})
const noKeys = providers(provider('anthropic'), provider('openai'), provider('openrouter'))
const withKey = providers(
  provider('anthropic', { key: { source: 'console', hint: '7f2a' }, on: true }),
)
const connected = {
  status: 200,
  body: { status: 'saved', botName: 'FooTag', scopesVerified: true },
}
const tokens = { botToken: 'xoxb-sentinel', signingSecret: '0123456789abcdef0123456789abcdef' }

/** Each route answers in turn, the last answer again; a route without one is a 404. */
function open(answers: Record<string, Answer[]>, path = '/setup') {
  const user = { email: 'ada@example.com', name: 'Ada Rossi' }
  const routes = { 'GET /api/session': [{ status: 200, body: { user } }], ...answers }
  const sent: unknown[] = []
  const visited: string[] = []
  const fetch = async (url: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const call = `${init?.method ?? 'GET'} ${String(url)}`
    const list: Answer[] = routes[call as keyof typeof routes] ?? [{ status: 404 }]
    const answer = (list.length > 1 ? list.shift() : list[0]) as Answer
    if (init?.body) sent.push([call, JSON.parse(String(init.body))])
    if (answer === 'network error') throw new TypeError('Failed to fetch')
    return new Response(JSON.stringify(answer.body ?? {}), { status: answer.status })
  }
  render(<App path={path} fetch={fetch} navigate={url => void visited.push(url)} />)
  return { sent, visited }
}

const type = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } })
const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }))
const saveTokens = async () => {
  await screen.findByLabelText('Signing Secret')
  type('Bot User OAuth Token', tokens.botToken)
  type('Signing Secret', tokens.signingSecret)
  press('Verifica e salva')
}
const steps = async () =>
  within(await screen.findByRole('list', { name: 'Passi del setup' }))
    .getAllByRole('listitem')
    .map(step => [step.textContent, step.getAttribute('aria-current')])
const invalid = (label: string) => screen.getByLabelText(label).getAttribute('aria-invalid')
const main = () => screen.getByRole('main').textContent

describe('Slack step (AC2, AC3)', () => {
  it('opens on a new installation with the prefilled app link', async () => {
    open({ 'GET /api/setup': [fresh] })
    expect(await steps()).toEqual([
      ['1. Slack', 'step'],
      ['2. Provider AI: da fare', null],
    ])
    expect(screen.getByRole('heading', { level: 1, name: 'Setup' })).toBeDefined()
    const link = screen.getByRole('link', { name: 'Crea l’app su Slack (nuova scheda)' })
    expect(link.getAttribute('href')).toBe(manifestUrl)
    expect(link.getAttribute('target')).toBe('_blank')
    for (const label of ['Bot User OAuth Token', 'Signing Secret'])
      expect(screen.getByLabelText(label).getAttribute('type')).toBe('password')
    expect(main()).toMatch(/Request URL non verificata\?.*salva.*Retry/i)
    expect(screen.getByRole('link', { current: 'page' }).textContent).toBe('Setup')
  })

  it('saves the tokens, then opens the provider step without them', async () => {
    const { sent } = open({
      'GET /api/setup': [fresh, slackDone],
      'POST /api/setup/slack': [connected],
      'GET /api/providers': [noKeys],
    })
    await saveTokens()
    expect((await screen.findByRole('status')).textContent).toMatch(
      /Slack collegato come @FooTag.*Retry/,
    )
    expect(sent).toEqual([['POST /api/setup/slack', tokens]])
    expect(await steps()).toEqual([
      ['✓ Slack: completato', null],
      ['2. Provider AI', 'step'],
    ])
    expect(document.documentElement.outerHTML).not.toContain('sentinel')
    expect(main()).not.toContain('app_mentions:read')
  })

  it('lists the permissions to check when Slack does not name them', async () => {
    open({
      'GET /api/setup': [fresh, slackDone],
      'POST /api/setup/slack': [
        { status: 200, body: { status: 'saved', botName: 'FooTag', scopesVerified: false } },
      ],
      'GET /api/providers': [noKeys],
    })
    await saveTokens()
    const text = (await screen.findByRole('status')).textContent
    for (const scope of SCOPES) expect(text).toContain(scope)
  })

  it.each<[string, Answer, string | undefined, RegExp]>([
    [
      'missing scopes',
      { status: 422, body: { error: 'missing_scope', scopes: ['files:write', 'groups:read'] } },
      'Bot User OAuth Token',
      /Mancano dei permessi.*files:write e groups:read.*reinstallala/,
    ],
    [
      'a refused token',
      { status: 422, body: { error: 'token_refused' } },
      'Bot User OAuth Token',
      /Slack ha rifiutato il token/,
    ],
    [
      'Slack unreachable',
      { status: 422, body: { error: 'slack_unreachable' } },
      'Bot User OAuth Token',
      /Slack non risponde/,
    ],
    [
      'something that is not a token',
      { status: 400, body: { error: 'invalid', field: 'botToken' } },
      'Bot User OAuth Token',
      /non è un bot token/,
    ],
    [
      'something that is not a signing secret',
      { status: 400, body: { error: 'invalid', field: 'signingSecret' } },
      'Signing Secret',
      /non è un signing secret/,
    ],
    ['a store failure', { status: 503, body: { error: 'unavailable' } }, undefined, /Riprova/],
    ['a network failure', 'network error', undefined, /Riprova/],
  ])('says why on %s, and that nothing was saved', async (_, answer, field, reason) => {
    open({ 'GET /api/setup': [fresh], 'POST /api/setup/slack': [answer] })
    await saveTokens()
    await waitFor(() => expect(main()).toMatch(reason))
    expect(main()).toMatch(/Non è stato salvato nulla/)
    expect(await screen.findAllByRole('alert')).toHaveLength(1)
    for (const label of ['Bot User OAuth Token', 'Signing Secret'])
      expect(invalid(label)).toBe(label === field ? 'true' : null)
    expect((await steps())[0]).toEqual(['1. Slack', 'step'])
  })
})

describe('provider step (AC3, AC4)', () => {
  const type1 = () => {
    type('Chiave API', 'sk-sentinel-7f2a')
    type('Modello 1', 'claude-x')
  }

  it('resumes here once Slack is connected, then ends on the summary', async () => {
    const { sent } = open({
      'GET /api/setup': [slackDone, complete],
      'GET /api/providers': [noKeys, withKey],
      'POST /api/providers': [{ status: 200, body: { status: 'saved' } }],
    })
    await screen.findByLabelText('Chiave API')
    expect(screen.queryByLabelText('Signing Secret')).toBeNull()
    expect(screen.queryByRole('switch')).toBeNull()
    expect(screen.queryByRole('dialog')).toBeNull()
    const choice = screen.getByRole('combobox', { name: 'Provider' })
    expect(within(choice).getAllByRole('option')).toHaveLength(3)
    expect(main()).toMatch(/modello nuovo risponde solo dopo.*prezzo/)
    type1()
    press('Verifica e salva')
    expect(await screen.findByText(/Tutto collegato/)).toBeDefined()
    expect(sent).toEqual([
      [
        'POST /api/providers',
        {
          id: 'anthropic',
          on: true,
          models: [{ id: 'claude-x' }],
          capUsd: null,
          key: 'sk-sentinel-7f2a',
        },
      ],
    ])
    expect(document.documentElement.outerHTML).not.toContain('sentinel')
  })

  it('says why a key is refused, and that nothing was saved', async () => {
    open({
      'GET /api/setup': [slackDone],
      'GET /api/providers': [noKeys],
      'POST /api/providers': [{ status: 422, body: { error: 'key_refused' } }],
    })
    await screen.findByLabelText('Chiave API')
    type1()
    press('Verifica e salva')
    await waitFor(() => expect(invalid('Chiave API')).toBe('true'))
    expect(main()).toMatch(/rifiutato la chiave.*Non è stato salvato nulla/)
  })

  it('says so when the save fails', async () => {
    open({
      'GET /api/setup': [slackDone],
      'GET /api/providers': [noKeys],
      'POST /api/providers': ['network error'],
    })
    await screen.findByLabelText('Chiave API')
    type1()
    press('Verifica e salva')
    expect((await screen.findByRole('alert')).textContent).toMatch(/non è cambiato nulla/)
  })

  it('opens first with Telegram only', async () => {
    open({
      'GET /api/setup': [state({ telegram: true, next: 'provider' })],
      'GET /api/providers': [noKeys],
    })
    expect((await steps())[0]).toEqual(['✓ Telegram: completato', null])
    expect(await screen.findByLabelText('Chiave API')).toBeDefined()
  })

  it('adds models to a provider with its key in the environment', async () => {
    const { sent } = open({
      'GET /api/setup': [slackDone, complete],
      'GET /api/providers': [
        providers(
          provider('anthropic'),
          provider('openai', { key: { source: 'environment' }, on: true }),
        ),
      ],
      'POST /api/providers': [{ status: 200, body: { status: 'saved' } }],
    })
    const choice = await screen.findByRole<HTMLSelectElement>('combobox', { name: 'Provider' })
    expect(choice.value).toBe('openai')
    expect(within(choice).getAllByRole('option')).toHaveLength(2)
    expect(main()).toContain('In uso: chiave dell’ambiente.')
    type('Modello 1', 'gpt-x')
    type('Contesto massimo del modello 1 (token)', '1000')
    press('Verifica e salva')
    expect(await screen.findByText(/Tutto collegato/)).toBeDefined()
    expect(sent).toEqual([
      [
        'POST /api/providers',
        { id: 'openai', on: true, models: [{ id: 'gpt-x', inputLimit: 1000 }], capUsd: null },
      ],
    ])
  })

  it('leads to Provider AI when every key is there but off', async () => {
    const off = { key: { source: 'environment' }, on: false, models: [{ id: 'claude-x' }] }
    open({
      'GET /api/setup': [slackDone],
      'GET /api/providers': [providers(provider('anthropic', off))],
    })
    const link = await screen.findByRole('link', { name: 'Apri Provider AI' })
    expect(link.getAttribute('href')).toBe('/provider-ai')
    expect(screen.queryByLabelText('Chiave API')).toBeNull()
  })

  it('says so when the providers cannot be read', async () => {
    open({ 'GET /api/setup': [slackDone], 'GET /api/providers': [{ status: 503 }] })
    expect((await screen.findByRole('alert')).textContent).toMatch(/Riprova/)
  })
})

describe('summary (AC3, AC4)', () => {
  it('shows what is connected, never a secret, and leads to the other pages', async () => {
    open({ 'GET /api/setup': [complete], 'GET /api/providers': [withKey] })
    expect(await steps()).toEqual([
      ['✓ Slack: completato', null],
      ['✓ Provider AI: completato', null],
    ])
    expect(await screen.findByText('Anthropic, chiave ••••7f2a.')).toBeDefined()
    expect(screen.getByText('Bot @FooTag. Token salvati dalla console.')).toBeDefined()
    const href = (name: string) => screen.getByRole('link', { name }).getAttribute('href')
    expect(href('Gestisci provider')).toBe('/provider-ai')
    expect(href('Vai alla dashboard')).toBe('/dashboard')
  })

  it('names the environment as the source', async () => {
    const slack = { source: 'environment', botName: 'FooTag' }
    open({
      'GET /api/setup': [state({ slack, provider: 'openai', next: null })],
      'GET /api/providers': [
        providers(provider('openai', { key: { source: 'environment' }, on: true })),
      ],
    })
    expect(await screen.findByText('OpenAI, chiave dell’ambiente.')).toBeDefined()
    expect(screen.getByText('Bot @FooTag. Token dell’ambiente.')).toBeDefined()
  })

  it('shows Telegram alone, with Slack still to connect', async () => {
    open({
      'GET /api/setup': [state({ telegram: true, provider: 'anthropic', next: null })],
      'GET /api/providers': [withKey],
    })
    expect(await screen.findByText('Configurato nell’ambiente.')).toBeDefined()
    press('Collega Slack')
    expect(screen.getByLabelText('Signing Secret')).toBeDefined()
  })
})

describe('replacing the tokens', () => {
  const start = async (answer: Answer) => {
    const app = open({
      'GET /api/setup': [complete],
      'GET /api/providers': [withKey],
      'POST /api/setup/slack': [answer],
    })
    fireEvent.click(await screen.findByRole('button', { name: 'Sostituisci token' }))
    return app
  }

  it('goes back to the summary, saying which bot is connected', async () => {
    await start(connected)
    expect(document.activeElement).toBe(screen.getByLabelText('Bot User OAuth Token'))
    await saveTokens()
    expect((await screen.findByRole('status')).textContent).toContain('collegato come @FooTag')
    expect(screen.getByRole('button', { name: 'Sostituisci token' })).toBeDefined()
  })

  it('keeps the previous ones on a refusal', async () => {
    await start({ status: 422, body: { error: 'token_refused' } })
    await saveTokens()
    await waitFor(() => expect(main()).toMatch(/Restano in uso i token precedenti/))
    expect(main()).not.toMatch(/Non è stato salvato nulla/)
  })

  it('can be cancelled', async () => {
    const { sent } = await start(connected)
    press('Annulla')
    expect(screen.queryByLabelText('Signing Secret')).toBeNull()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Sostituisci token' }))
    expect(sent).toEqual([])
  })
})

describe('without access (AC5)', () => {
  it('tells any other role who can complete it', async () => {
    open({ 'GET /api/setup': [{ status: 403, body: { error: 'org_admin_required' } }] })
    expect((await screen.findByRole('alert')).textContent).toMatch(
      /Serve un admin org.*Chiedi a chi amministra FooTag/,
    )
    const link = screen.getByRole('link', { name: 'Vai alla dashboard' })
    expect(link.getAttribute('href')).toBe('/dashboard')
    expect(screen.queryByRole('list', { name: 'Passi del setup' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Verifica e salva' })).toBeNull()
  })

  it.each<Answer>([{ status: 503 }, 'network error'])(
    'says so when setup is unavailable (%j)',
    async answer => {
      open({ 'GET /api/setup': [answer] })
      expect((await screen.findByRole('alert')).textContent).toMatch(/Riprova/)
    },
  )

  it('leads to sign-in and back once the session is over', async () => {
    const { visited } = open({ 'GET /api/setup': [{ status: 401 }] })
    await waitFor(() => expect(visited).toEqual(['/sign-in?return=%2Fsetup']))
  })
})

describe('home (AC4)', () => {
  const dashboard = { 'GET /api/dashboard': [{ status: 503 }] }

  it.each([
    ['Slack', fresh],
    ['the provider', slackDone],
  ])('is setup while %s is missing', async (_, missing) => {
    const { visited } = open({ 'GET /api/setup': [missing], ...dashboard }, '/')
    await waitFor(() => expect(visited).toEqual(['/setup']))
    expect(screen.queryByRole('heading', { level: 1 })).toBeNull()
  })

  it.each<[string, Answer]>([
    ['setup is complete', complete],
    ['the user is not an org admin', { status: 403, body: { error: 'org_admin_required' } }],
    ['setup is unavailable', { status: 503 }],
  ])('is the dashboard when %s', async (_, answer) => {
    const { visited } = open({ 'GET /api/setup': [answer], ...dashboard }, '/')
    expect(await screen.findByRole('heading', { level: 1, name: 'Dashboard' })).toBeDefined()
    expect(visited).toEqual([])
  })

  it('leaves the dashboard reachable while a step is missing', async () => {
    const { visited } = open({ 'GET /api/setup': [fresh], ...dashboard }, '/dashboard')
    expect(await screen.findByRole('heading', { level: 1, name: 'Dashboard' })).toBeDefined()
    expect(screen.getByRole('link', { current: 'page' }).textContent).toBe('Dashboard')
    expect(visited).toEqual([])
  })
})
