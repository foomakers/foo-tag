import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { App } from './App'

const agents = {
  pi: [
    { provider: 'anthropic', models: ['claude-a', 'claude-b'] },
    { provider: 'openai', models: ['gpt-a'] },
  ],
  'managed-agents': [{ provider: 'anthropic', models: ['claude-a', 'claude-b'] }],
}
const active = { ...agents, 'claude-code': [{ provider: 'anthropic', models: ['claude-b'] }] }
const agentUnavailable = { field: 'agent', allowed: ['pi', 'managed-agents'] }
const web = {
  id: 'e-1',
  name: 'Web',
  agent: 'pi',
  provider: 'openai',
  model: 'gpt-a',
  effort: 'high',
  setupScript: 'pnpm install',
  variables: [
    { name: 'NODE_ENV', value: 'test' },
    { name: 'FLAGS', value: 'a=b' },
  ],
  orgDefault: true,
}
const managed = {
  id: 'e-2',
  name: 'Managed',
  agent: 'managed-agents',
  provider: 'anthropic',
  model: 'claude-a',
  setupScript: '',
  variables: [],
  orgDefault: false,
}
const old = { ...managed, id: 'e-3', name: 'Old', model: 'gone' }
const stale = { ...old, invalid: { field: 'model', allowed: ['claude-a', 'claude-b'] } }

type Answer = { status: number; body?: unknown } | 'network error'
const listed = (environments: object[], editable = true, choices = agents): Answer => ({
  status: 200,
  body: { environments, agents: choices, efforts: ['low', 'medium', 'high'], editable },
})
const saved: Answer = { status: 200, body: { status: 'saved', id: 'e-1' } }

/** Lists answer in turn, the last one again; every write gets the same answer. */
function open(lists: Answer[], write: Answer = saved) {
  const sent: [string, unknown][] = []
  const visited: string[] = []
  const answerOf = (url: string, init?: RequestInit): Answer => {
    if (url === '/api/session')
      return { status: 200, body: { user: { email: 'ada@example.com', name: 'Ada' } } }
    if (init?.method !== 'PUT') return (lists.length > 1 ? lists.shift() : lists[0]) as Answer
    sent.push([url, JSON.parse(String(init.body))])
    return write
  }
  const fetch = async (url: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const answer = answerOf(String(url), init)
    if (answer === 'network error') throw new TypeError('Failed to fetch')
    return new Response(JSON.stringify(answer.body ?? {}), { status: answer.status })
  }
  render(<App path='/ambienti' fetch={fetch} navigate={url => void visited.push(url)} />)
  return { sent, visited }
}

const card = async (name: string) => screen.findByRole('article', { name })
const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }))
const edit = async (name: string) => {
  await card(name)
  click(`Modifica ${name}`)
}
const field = (name: string) => screen.getByLabelText<HTMLInputElement>(name)
const type = (name: string, value: string) => fireEvent.change(field(name), { target: { value } })
const options = (name: string) =>
  [...(field(name) as unknown as HTMLSelectElement).options].map(o => o.text)
const chosen = (name: string) =>
  (field(name) as unknown as HTMLSelectElement).selectedOptions[0]?.text
const AUTO_STOP = 'Auto-stop (minuti)'
const FIELDS = [
  'Nome',
  'Agent',
  'Provider',
  'Modello di default',
  'Effort',
  'Script di setup',
  'Variabili (non segrete)',
  'Rete',
  AUTO_STOP,
]

describe('environments page', () => {
  it('lists them with agent, provider, model and the org default (AC1)', async () => {
    open([listed([managed, web])])
    const first = await card('Web')
    expect(first.textContent).toMatch(/pi.*OpenAI.*gpt-a.*high/)
    expect(within(first).getByText('Default org')).toBeDefined()
    const second = await card('Managed')
    expect(second.textContent).toMatch(/Managed Agents.*Anthropic.*claude-a/)
    expect(within(second).queryByText('Default org')).toBeNull()
    expect(screen.getByRole('heading', { level: 1, name: 'Ambienti' })).toBeDefined()
    expect(screen.getByRole('link', { current: 'page' }).textContent).toBe('Ambienti')
    expect(screen.getByRole('main').textContent).toMatch(/vale per le sandbox create dopo/)
  })

  it('edits one, starting from its values, and shows what the server has', async () => {
    const { sent } = open([listed([web]), listed([{ ...web, name: 'Web 2' }])])
    await edit('Web')
    expect(field('Nome').value).toBe('Web')
    expect(chosen('Provider')).toBe('OpenAI')
    expect(field('Variabili (non segrete)').value).toBe('NODE_ENV=test\nFLAGS=a=b')
    type('Nome', 'Web 2')
    type('Effort', '')
    type('Script di setup', 'npm ci')
    type('Variabili (non segrete)', 'NODE_ENV=prod\n\nEMPTY=\nURL=http://x?a=b')
    click('Salva')
    expect((await screen.findByRole('status')).textContent).toMatch(/Web 2/)
    expect(sent).toEqual([
      [
        '/api/environments',
        {
          id: 'e-1',
          name: 'Web 2',
          agent: 'pi',
          provider: 'openai',
          model: 'gpt-a',
          autoStopMinutes: 30,
          setupScript: 'npm ci',
          variables: [
            { name: 'NODE_ENV', value: 'prod' },
            { name: 'EMPTY', value: '' },
            { name: 'URL', value: 'http://x?a=b' },
          ],
        },
      ],
    ])
    expect(await card('Web 2')).toBeDefined()
    expect(screen.queryByLabelText('Nome')).toBeNull()
  })

  it('creates one, without an id', async () => {
    const { sent } = open([listed([])])
    fireEvent.click(await screen.findByRole('button', { name: 'Nuovo ambiente' }))
    type('Nome', 'Api')
    click('Salva')
    await screen.findByRole('status')
    expect(sent).toEqual([
      [
        '/api/environments',
        {
          name: 'Api',
          agent: 'pi',
          provider: 'anthropic',
          model: 'claude-a',
          autoStopMinutes: 30,
          setupScript: '',
          variables: [],
          network: { level: 'none' },
        },
      ],
    ])
  })

  it('offers only what the agent can use (AC4)', async () => {
    open([listed([web])])
    await edit('Web')
    expect(options('Provider')).toEqual(['Anthropic', 'OpenAI'])
    expect(options('Modello di default')).toEqual(['gpt-a'])
    type('Agent', 'managed-agents')
    expect(options('Provider')).toEqual(['Anthropic'])
    expect(chosen('Modello di default')).toBe('claude-a')
    type('Agent', 'pi')
    type('Provider', 'openai')
    expect(options('Modello di default')).toEqual(['gpt-a'])
    expect(chosen('Modello di default')).toBe('gpt-a')
  })

  it('keeps pi and Managed Agents when Claude Code is off, installing or failed', async () => {
    open([listed([])])
    fireEvent.click(await screen.findByRole('button', { name: 'Nuovo ambiente' }))
    expect(options('Agent')).toEqual(['pi', 'Managed Agents'])
    expect(chosen('Agent')).toBe('pi')
  })

  it('offers active Claude Code and saves its allowed Anthropic model', async () => {
    const { sent } = open([listed([web], true, active)])
    await edit('Web')
    expect(options('Agent')).toContain('Claude Code')
    type('Agent', 'claude-code')
    expect(field('Auto-stop').value).toBe('a fine run')
    expect(field('Auto-stop').disabled).toBe(true)
    expect(options('Provider')).toEqual(['Anthropic'])
    expect(options('Modello di default')).toEqual(['claude-b'])
    click('Salva')
    await screen.findByRole('status')
    expect(sent[0]![1]).not.toHaveProperty('autoStopMinutes')
    expect(sent).toMatchObject([
      [
        '/api/environments',
        { id: web.id, agent: 'claude-code', provider: 'anthropic', model: 'claude-b' },
      ],
    ])
  })

  it('keeps a disabled Claude Code visible as invalid until an admin replaces it', async () => {
    const retired = { ...managed, name: 'Docs', agent: 'claude-code', invalid: agentUnavailable }
    const { sent } = open([listed([retired])])
    const item = await card('Docs')
    expect(item.textContent).toContain('Non valido')
    expect(item.textContent).toContain('Claude Code')
    expect(within(item).queryByRole('button', { name: /default/ })).toBeNull()
    click('Modifica Docs')
    expect(field('Agent').getAttribute('aria-invalid')).toBe('true')
    expect(chosen('Agent')).toMatch(/non più disponibile|seleziona|scegli/i)
    expect(options('Agent')).not.toContain('Claude Code')
    expect(sent).toEqual([])
    type('Agent', 'pi')
    expect(field('Agent').getAttribute('aria-invalid')).not.toBe('true')
    expect(options('Agent')).toEqual(['pi', 'Managed Agents'])
    click('Salva')
    await screen.findByRole('status')
    expect(sent).toMatchObject([['/api/environments', { id: retired.id, agent: 'pi' }]])
  })

  it('makes a valid one the org default', async () => {
    const after = [
      { ...managed, orgDefault: true },
      { ...web, orgDefault: false },
    ]
    const { sent } = open([listed([managed, web, stale]), listed(after)])
    await card('Web')
    expect(screen.queryByRole('button', { name: 'Imposta Web come default' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Imposta Old come default' })).toBeNull()
    click('Imposta Managed come default')
    expect((await screen.findByRole('status')).textContent).toMatch(/Managed/)
    expect(sent).toEqual([['/api/environments/default', { id: 'e-2' }]])
    expect(within(await card('Managed')).getByText('Default org')).toBeDefined()
  })

  it('flags one that is no longer valid, and what to change', async () => {
    open([listed([stale])])
    expect((await card('Old')).textContent).toMatch(/Non valido/)
    await edit('Old')
    expect(chosen('Modello di default')).toMatch(/gone \(non più disponibile\)/)
    expect(field('Modello di default').getAttribute('aria-invalid')).toBe('true')
  })

  it('is read-only for who is not an org admin', async () => {
    open([listed([managed, web], false)])
    await card('Web')
    expect(screen.queryByRole('button', { name: /Nuovo|Modifica|Imposta/ })).toBeNull()
    click('Vedi Web')
    expect(screen.getByText('Sola lettura')).toBeDefined()
    for (const name of FIELDS) expect(field(name).disabled).toBe(true)
    expect(screen.queryByRole('button', { name: 'Salva' })).toBeNull()
  })
})

describe('OpenCode Go environments (#170)', () => {
  const go = { provider: 'opencode-go', models: ['glm-5.3', 'minimax-m3'] }
  const choices = { ...active, pi: [...active.pi, go] }
  const bound = { ...web, provider: go.provider, model: 'minimax-m3', orgDefault: false }

  it('offers the subscription only for pi and saves a listed model', async () => {
    const { sent } = open([listed([web], true, choices), listed([bound], true, choices)])
    await edit('Web')
    expect(options('Provider')).toContain('OpenCode Go')
    type('Provider', go.provider)
    expect(options('Modello di default')).toEqual(go.models)
    for (const agent of ['managed-agents', 'claude-code']) {
      type('Agent', agent)
      expect(options('Provider')).toEqual(['Anthropic'])
      type('Agent', 'pi')
      type('Provider', go.provider)
    }
    type('Modello di default', bound.model)
    click('Salva')
    await screen.findByRole('status')
    expect(sent).toMatchObject([
      ['/api/environments', { agent: 'pi', provider: go.provider, model: bound.model }],
    ])
    expect((await card('Web')).textContent).toContain('pi · OpenCode Go · minimax-m3')
  })

  it('shows a disabled subscription as invalid without silently switching providers', async () => {
    const invalid = { field: 'provider', allowed: ['anthropic', 'openai'] }
    const { sent } = open([listed([{ ...bound, invalid }])])
    const item = await card('Web')
    expect(item.textContent).toMatch(/Non valido.*OpenCode Go/)
    expect(within(item).queryByRole('button', { name: /default/ })).toBeNull()
    await edit('Web')
    expect(chosen('Provider')).toBe('OpenCode Go (non più disponibile)')
    expect(field('Provider').getAttribute('aria-invalid')).toBe('true')
    expect(sent).toEqual([])
  })
})

describe('environment network rules', () => {
  const limited = { ...web, network: { level: 'allowlist', domains: ['github.com', 'npmjs.org'] } }
  const sentNetwork = (sent: [string, unknown][]) => (sent[0]?.[1] as { network?: object }).network

  it('a new one starts with none', async () => {
    open([listed([])])
    fireEvent.click(await screen.findByRole('button', { name: 'Nuovo ambiente' }))
    expect(chosen('Rete')).toBe('Nessuna')
    expect(options('Rete')).toEqual(['Nessuna', 'Limitata', 'Completa'])
    expect(screen.queryByLabelText('Domini consentiti')).toBeNull()
  })

  it('does not carry pi egress into Claude Code when changing agents', async () => {
    const { sent } = open([listed([limited], true, active)])
    await edit('Web')
    type('Agent', 'claude-code')
    expect(screen.queryByLabelText('Rete')).toBeNull()
    expect(screen.queryByLabelText('Domini consentiti')).toBeNull()
    click('Salva')
    await screen.findByRole('status')
    expect(sent[0]?.[1]).not.toHaveProperty('network')
  })

  it('clears hidden rules when resaving Claude Code and defaults to none on return to pi', async () => {
    const claude = { ...managed, name: 'Docs', agent: 'claude-code', model: 'claude-b' }
    const { sent } = open([listed([{ ...claude, network: { level: 'open' } }], true, active)])
    await edit('Docs')
    type('Agent', 'pi')
    expect(chosen('Rete')).toBe('Nessuna')
    type('Agent', 'claude-code')
    click('Salva')
    await screen.findByRole('status')
    expect(sent[0]?.[1]).toMatchObject({ agent: 'claude-code' })
    expect(sent[0]?.[1]).not.toHaveProperty('network')
  })

  it('one saved without rules stays so', async () => {
    const { sent } = open([listed([web])])
    await edit('Web')
    expect(chosen('Rete')).toBe('Senza regole (come prima)')
    expect(options('Rete')).toEqual([
      'Senza regole (come prima)',
      'Nessuna',
      'Limitata',
      'Completa',
    ])
    click('Salva')
    await screen.findByRole('status')
    expect(sent[0]?.[1]).not.toHaveProperty('network')
  })

  it('one with rules can go back to none saved', async () => {
    const { sent } = open([listed([limited])])
    await edit('Web')
    type('Rete', '')
    expect(chosen('Rete')).toBe('Senza regole (come prima)')
    click('Salva')
    await screen.findByRole('status')
    expect(sent[0]?.[1]).not.toHaveProperty('network')
  })

  it('sends the domains split on commas, spaces and lines', async () => {
    const { sent } = open([listed([web])])
    await edit('Web')
    type('Rete', 'allowlist')
    type('Domini consentiti', 'github.com, *.github.com\n\nnpmjs.org pypi.org,')
    click('Salva')
    await screen.findByRole('status')
    const domains = ['github.com', '*.github.com', 'npmjs.org', 'pypi.org']
    expect(sentNetwork(sent)).toEqual({ level: 'allowlist', domains })
  })

  it('shows the saved domains, and drops them with another level', async () => {
    const { sent } = open([listed([limited])])
    await edit('Web')
    expect(chosen('Rete')).toBe('Limitata')
    expect(field('Domini consentiti').value.split(/[\s,]+/)).toEqual(limited.network.domains)
    type('Rete', 'open')
    expect(screen.queryByLabelText('Domini consentiti')).toBeNull()
    click('Salva')
    await screen.findByRole('status')
    expect(sentNetwork(sent)).toStrictEqual({ level: 'open' })
  })

  it.each<[string, object, string]>([
    [
      'a refused domain',
      { index: 1 },
      'Dominio 10.0.0.1 non valido: solo nomi come github.com o *.github.com.',
    ],
    ['an empty or too long list', {}, 'Specifica da 1 a 50 domini.'],
  ])('%s says why and marks the domains', async (_, at, text) => {
    const body = { error: 'invalid_field', field: 'network', ...at }
    open([listed([limited])], { status: 422, body })
    await edit('Web')
    type('Domini consentiti', 'github.com, 10.0.0.1')
    click('Salva')
    expect((await screen.findByRole('alert')).textContent).toBe(text)
    const marked = [...FIELDS, 'Domini consentiti'].filter(
      f => field(f).getAttribute('aria-invalid') === 'true',
    )
    expect(marked).toEqual(['Domini consentiti'])
  })

  it.each<[string, object]>([
    ['nessuna', { network: { level: 'none' } }],
    ['limitata', { network: limited.network }],
    ['completa', { network: { level: 'open' } }],
    ['senza regole', {}],
  ])('the card says Rete: %s', async (label, rules) => {
    open([listed([{ ...web, ...rules }])])
    expect((await card('Web')).textContent).toContain(`Rete: ${label}`)
  })
})

describe('auto-stop (#165)', () => {
  const body = (sent: [string, unknown][]) => sent[0]![1] as Record<string, unknown>

  it('lists the time of each pi environment, and automatico for Managed Agents', async () => {
    const kept = (id: string, autoStopMinutes?: number) => ({
      ...{ ...web, id, name: id },
      ...(autoStopMinutes !== undefined && { autoStopMinutes }),
    })
    open([listed([kept('old'), kept('hour', 60), kept('one', 1), kept('none', 0), managed])])
    expect((await card('old')).textContent).toContain('Spegnimento dopo 30 minuti')
    expect((await card('hour')).textContent).toContain('Spegnimento dopo 60 minuti')
    expect((await card('one')).textContent).toContain('Spegnimento dopo 1 minuto')
    expect((await card('none')).textContent).toContain('Spegnimento a fine run')
    expect((await card('Managed')).textContent).toContain('Spegnimento automatico')
  })

  it('saves the minutes of a pi environment', async () => {
    const { sent } = open([listed([{ ...web, autoStopMinutes: 60 }])])
    await edit('Web')
    expect(field(AUTO_STOP).value).toBe('60')
    expect(field(AUTO_STOP).inputMode).toBe('numeric')
    type(AUTO_STOP, ' 0 ')
    click('Salva')
    await screen.findByRole('status')
    expect(body(sent)['autoStopMinutes']).toBe(0)
  })

  it('is automatico for Managed Agents, with nothing to save', async () => {
    const { sent } = open([listed([managed])])
    await edit('Managed')
    expect(field('Auto-stop').value).toBe('automatico')
    expect(field('Auto-stop').disabled).toBe(true)
    type('Agent', 'pi')
    expect(field(AUTO_STOP).value).toBe('30')
    type('Agent', 'managed-agents')
    click('Salva')
    await screen.findByRole('status')
    expect(body(sent)).not.toHaveProperty('autoStopMinutes')
  })

  it.each(['', 'x', '-1', '241', '1.5'])(
    'leaves %j to the server, which refuses it',
    async text => {
      const refused: Answer = {
        ...{ status: 422, body: { error: 'invalid_field', field: 'autoStopMinutes' } },
      }
      const { sent } = open([listed([web])], refused)
      await edit('Web')
      type(AUTO_STOP, text)
      click('Salva')
      expect((await screen.findByRole('alert')).textContent).toMatch(/Auto-stop.*da 0 a 240/)
      expect(field(AUTO_STOP).getAttribute('aria-invalid')).toBe('true')
      expect(field(AUTO_STOP).value).toBe(text)
      const value = body(sent)['autoStopMinutes']
      expect(Number.isInteger(value) && Number(value) >= 0 && Number(value) <= 240).toBe(false)
    },
  )
})

describe('environment refusals and failures', () => {
  it('names the agent field when Claude Code was disabled during editing', async () => {
    const docs = { ...managed, name: 'Docs', agent: 'claude-code', model: 'claude-b' }
    open([listed([docs], true, active)], {
      status: 422,
      body: { error: 'not_allowed', ...agentUnavailable },
    })
    await edit('Docs')
    click('Salva')
    expect((await screen.findByRole('alert')).textContent).toMatch(/Agent.*pi.*Managed Agents/)
    expect(field('Agent').getAttribute('aria-invalid')).toBe('true')
    expect(chosen('Agent')).toBe('Claude Code')
  })

  const secret = { error: 'secret', field: 'variables', variable: 'FLAGS' }
  it.each<[string, Answer, RegExp, string | undefined]>([
    [
      'a secret-looking name (AC3)',
      { status: 422, body: { ...secret, rule: 'name' } },
      /FLAGS.*nome/,
      'Variabili (non segrete)',
    ],
    [
      'a secret-looking value (AC3)',
      { status: 422, body: { ...secret, rule: 'value' } },
      /FLAGS.*valore/,
      'Variabili (non segrete)',
    ],
    [
      'a secret in the script (AC3)',
      { status: 422, body: { error: 'secret', field: 'setupScript', rule: 'value' } },
      /Script di setup/,
      'Script di setup',
    ],
    [
      'a provider not allowed (AC4)',
      { status: 422, body: { error: 'not_allowed', field: 'provider', allowed: ['anthropic'] } },
      /Provider.*Anthropic/,
      'Provider',
    ],
    [
      'a Claude subscription',
      { status: 422, body: { error: 'claude_subscription', field: 'provider' } },
      /abbonamenti Claude/i,
      'Provider',
    ],
    [
      'a ChatGPT subscription',
      { status: 422, body: { error: 'chatgpt_subscription', field: 'provider' } },
      /abbonamenti ChatGPT/i,
      'Provider',
    ],
    [
      'an unlisted subscription',
      { status: 422, body: { error: 'not_on_shared_use_list', field: 'provider' } },
      /uso condiviso/i,
      'Provider',
    ],
    [
      'a model not allowed (AC4)',
      { status: 422, body: { error: 'not_allowed', field: 'model', allowed: ['only-x'] } },
      /Modello.*only-x/,
      'Modello di default',
    ],
    ['a taken name', { status: 409, body: { error: 'name_taken' } }, /nome/, 'Nome'],
    [
      'an invalid variable',
      { status: 422, body: { error: 'invalid_field', field: 'variables', index: 1 } },
      /FLAGS/,
      'Variabili (non segrete)',
    ],
    [
      'an invalid name',
      { status: 422, body: { error: 'invalid_field', field: 'name' } },
      /Nome/,
      'Nome',
    ],
    ['a lost role', { status: 403, body: { error: 'org_admin_required' } }, /admin org/, undefined],
    ['an unknown one', { status: 404, body: { error: 'unknown' } }, /non esiste più/, undefined],
    ['a failing store', { status: 503, body: { error: 'unavailable' } }, /Riprova/, undefined],
    ['a network error', 'network error', /Riprova/, undefined],
  ])('%s says why and keeps the draft', async (_, answer, text, marked) => {
    open([listed([web])], answer)
    await edit('Web')
    type('Nome', 'Draft')
    click('Salva')
    expect((await screen.findByRole('alert')).textContent).toMatch(text)
    expect(field('Nome').value).toBe('Draft')
    expect(FIELDS.filter(f => field(f).getAttribute('aria-invalid') === 'true')).toEqual(
      marked ? [marked] : [],
    )
    expect(screen.queryByRole('status')).toBeNull()
  })

  it.each<Answer>([{ status: 503 }, 'network error'])('says so when the list fails', async a => {
    open([a])
    expect((await screen.findByRole('alert')).textContent).toMatch(/Riprova/)
    expect(screen.queryByRole('article')).toBeNull()
  })

  it('leads to sign-in when the session ended', async () => {
    const { visited } = open([{ status: 401 }])
    await waitFor(() => expect(visited).toEqual(['/sign-in?return=%2Fambienti']))
  })
})
