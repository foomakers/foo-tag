import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { App } from '../../App'
import { fakeApi, standInDialogs, type Answer } from '../fakeApi'

beforeAll(standInDialogs)
afterEach(cleanup)

const anthropic = {
  id: 'anthropic',
  key: { source: 'environment' },
  on: true,
  models: [{ id: 'claude-x', effort: true }, { id: 'claude-y' }],
  capUsd: null,
}
const openai = {
  id: 'openai',
  key: { source: 'console', hint: '7f2a' },
  on: false,
  models: [{ id: 'gpt-x', inputLimit: 1000 }],
  capUsd: 150,
}
const openrouter = { id: 'openrouter', key: null, on: false, models: [], capUsd: null }
const list = {
  defaultModel: 'claude-x',
  providers: [anthropic, openai, openrouter],
  subscriptions: ['opencode-go'],
}
const listed = (over: object = {}): Answer => ({ status: 200, body: { ...list, ...over } })
const saved = { status: 200, body: { status: 'saved' } }

function open(lists: Answer[] = [listed()], save: Answer = saved) {
  const { fetch, sent } = fakeApi('/api/providers', lists, save)
  const visited: string[] = []
  render(<App path='/provider-ai' fetch={fetch} navigate={url => void visited.push(url)} />)
  return { sent, visited }
}
const row = async (name: RegExp) =>
  within(await screen.findByRole('table', { name: 'Provider' })).getByRole('row', { name })
const edit = async (name: RegExp) => {
  fireEvent.click(within(await row(name)).getByRole('button', { name: /Modifica/ }))
  return within(screen.getByRole('dialog'))
}
const type = (field: HTMLElement, value: string) => fireEvent.change(field, { target: { value } })
type Form = ReturnType<typeof within>
const submit = (form: Form) => fireEvent.click(form.getByRole('button', { name: 'Salva' }))

describe('Provider AI (AC1, AC2)', () => {
  it('lists access by hint, models, cap and status', async () => {
    open()
    expect((await row(/Anthropic/)).textContent).toMatch(
      /Chiave dell’ambiente.*claude-x, claude-y.*—.*attivo/,
    )
    expect((await row(/OpenAI/)).textContent).toMatch(/Chiave ••••7f2a.*gpt-x.*150\sUSD.*spento/)
    expect(screen.queryByRole('row', { name: /OpenRouter/ })).toBeNull()
    expect(screen.getByText(/mai rileggere/).textContent).toContain('claude-x')
    const nav = screen.getByRole('link', { name: 'Provider AI' })
    expect(nav.getAttribute('aria-current')).toBe('page')
  })

  it('shows OpenCode Go read-only', async () => {
    open()
    const subscription = await row(/OpenCode Go/)
    expect(subscription.textContent).toContain('Abbonamento (ambiente)')
    expect(within(subscription).queryByRole('button')).toBeNull()
  })

  it('saves models, cap and switch without sending a key', async () => {
    const { sent } = open()
    const form = await edit(/OpenAI/)
    fireEvent.click(form.getByRole('switch', { name: 'Attivo' }))
    type(form.getByLabelText('Tetto mensile (USD)'), '99,5')
    fireEvent.click(form.getByRole('button', { name: 'Aggiungi modello' }))
    type(form.getByLabelText('Modello 2'), 'gpt-y')
    type(form.getByLabelText('Contesto massimo del modello 2 (token)'), '2000')
    fireEvent.click(form.getByLabelText('Il modello 2 accetta l’effort'))
    submit(form)
    await screen.findByRole('status')
    expect(sent).toEqual([
      {
        id: 'openai',
        on: true,
        models: [
          { id: 'gpt-x', inputLimit: 1000 },
          { id: 'gpt-y', inputLimit: 2000, effort: true },
        ],
        capUsd: 99.5,
      },
    ])
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('removes a model and an empty cap means no cap', async () => {
    const { sent } = open()
    const form = await edit(/Anthropic/)
    expect(form.queryByLabelText(/Contesto massimo/)).toBeNull()
    fireEvent.click(form.getByRole('button', { name: 'Rimuovi modello 2' }))
    submit(form)
    await screen.findByRole('status')
    expect(sent[0]).toMatchObject({ models: [{ id: 'claude-x', effort: true }], capUsd: null })
  })

  it('adds a provider that has no key yet', async () => {
    const { sent } = open()
    fireEvent.click(await screen.findByRole('button', { name: '+ Aggiungi provider' }))
    const form = within(screen.getByRole('dialog', { name: 'Aggiungi provider' }))
    const choice = form.getByRole('combobox', { name: 'Provider' })
    expect(choice.textContent).toBe('OpenRouter')
    type(form.getByLabelText('Chiave API'), 'or-key-0001')
    type(form.getByLabelText('Modello 1'), 'acme/m')
    type(form.getByLabelText('Contesto massimo del modello 1 (token)'), '8000')
    submit(form)
    await screen.findByRole('status')
    expect(sent[0]).toMatchObject({ id: 'openrouter', on: true, key: 'or-key-0001' })
  })

  it('says when a new key applies and when the default model moved', async () => {
    open([listed()], { status: 200, body: { status: 'saved', defaultModel: 'gpt-x' } })
    const form = await edit(/OpenAI/)
    type(form.getByLabelText('Chiave API'), 'sk-new-key-0001')
    submit(form)
    const text = (await screen.findByRole('status')).textContent
    expect(text).toMatch(/60 secondi/)
    expect(text).toMatch(/predefinito.*gpt-x/)
  })
})

describe('OpenCode Go subscription (#170)', () => {
  const id = 'opencode-go'
  const empty = { id, on: false, models: [], key: null }
  const models = ['glm-5.3', 'minimax-m3']
  const active = { id, on: true, models, key: { source: 'console', hint: 'f410' } }
  const key = 'fixture-only-f410'
  const name = /OpenCode Go/

  function subscription(initial: object, after = initial, answer: Answer = saved) {
    const reads = fakeApi(
      '/api/providers',
      [listed({ subscription: initial }), listed({ subscription: after })],
      { status: 404 },
    )
    const writes = fakeApi('/api/subscriptions', [], answer)
    const fetch: typeof globalThis.fetch = (url, init) =>
      (init?.method === 'POST' ? writes : reads).fetch(url, init)
    render(<App path='/provider-ai' fetch={fetch} navigate={() => {}} />)
    return writes.sent
  }

  it('says unavailable when only the catalogue is present', async () => {
    open()
    expect((await row(name)).textContent).toMatch(/non disponibile|disabilitato/i)
  })

  it('starts off, explains pi-only usage and saves model IDs and a first key', async () => {
    const sent = subscription(empty, active)
    expect((await row(name)).textContent).toMatch(/spento/i)
    const form = await edit(name)
    const dialog = screen.getByRole('dialog', { name })
    expect(dialog.textContent).toMatch(/solo.*\bpi\b/i)
    expect(dialog.textContent).toMatch(/nessun.*costo|spesa zero|zero.*spesa/i)
    expect(dialog.textContent).toMatch(/chat/i)
    expect(form.queryByLabelText(/Tetto mensile|Contesto massimo|effort/i)).toBeNull()
    fireEvent.click(form.getByRole('switch', { name: 'Attivo' }))
    type(form.getByLabelText(/Modelli ammessi/), ' glm-5.3, minimax-m3 ')
    type(form.getByLabelText('Credenziale'), key)
    submit(form)
    await screen.findByRole('status')
    expect(sent).toEqual([{ id, on: true, models, key }])
    expect((await row(name)).textContent).toMatch(
      /Abbonamento.*••••f410.*glm-5.3, minimax-m3.*—.*attivo/i,
    )
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.getByRole('main').textContent).not.toContain(key)
  })

  it('turns off without re-sending a key', async () => {
    const sent = subscription(active, { ...active, on: false })
    const form = await edit(name)
    const field = form.getByLabelText<HTMLInputElement>('Credenziale')
    expect(field.type).toBe('password')
    expect(field.value).toBe('')
    fireEvent.click(form.getByRole('switch', { name: 'Attivo' }))
    submit(form)
    await screen.findByRole('status')
    expect(sent).toEqual([{ id, on: false, models }])
    expect((await row(name)).textContent).toMatch(/spento/i)
  })

  it('replaces a key and reopens with only the new hint', async () => {
    const sent = subscription(active, { ...active, key: { source: 'console', hint: '99aa' } })
    const form = await edit(name)
    type(form.getByLabelText('Credenziale'), 'replacement-99aa')
    submit(form)
    await screen.findByRole('status')
    expect(sent).toEqual([{ id, on: true, models, key: 'replacement-99aa' }])
    expect((await row(name)).textContent).toContain('••••99aa')
    const reopened = await edit(name)
    expect(reopened.getByLabelText<HTMLInputElement>('Credenziale').value).toBe('')
    expect(screen.getByRole('dialog').textContent).not.toContain('replacement-99aa')
  })

  it.each([' ', 'glm-5.3, glm-5.3'])('refuses model list %j before saving', async value => {
    const sent = subscription(active)
    const form = await edit(name)
    const field = form.getByLabelText(/Modelli ammessi/)
    type(field, value)
    submit(form)
    expect(field.getAttribute('aria-invalid')).toBe('true')
    expect(sent).toEqual([])
  })

  it.each<[string, RegExp]>([
    ['claude_subscription', /Claude/],
    ['chatgpt_subscription', /ChatGPT/],
    ['not_on_shared_use_list', /uso condiviso/i],
    ['key_refused', /rifiutato la chiave.*••••f410/],
    ['key_unreachable', /non risponde.*••••f410/],
    ['key_required', /serve una chiave/i],
  ])('explains %s without echoing the credential', async (error, reason) => {
    const before = error === 'key_required' ? empty : active
    subscription(before, before, { status: 422, body: { error } })
    const form = await edit(name)
    const field = form.getByLabelText('Credenziale')
    if (error === 'key_required') type(form.getByLabelText(/Modelli ammessi/), 'glm-5.3')
    else type(field, 'rejected-fixture')
    submit(form)
    await waitFor(() => expect(field.getAttribute('aria-invalid')).toBe('true'))
    const dialog = screen.getByRole('dialog')
    expect(dialog.textContent).toMatch(reason)
    expect(dialog.textContent).not.toContain('rejected-fixture')
    expect(screen.queryByRole('status')).toBeNull()
  })
})

describe('refused saves', () => {
  it.each([
    ['key_refused', /rifiutato la chiave.*••••7f2a/],
    ['key_unreachable', /non risponde.*••••7f2a/],
  ])('%s: says why at the key and that the previous one stays', async (error, reason) => {
    open([listed()], { status: 422, body: { error } })
    const form = await edit(/OpenAI/)
    type(form.getByLabelText('Chiave API'), 'sk-new-key-0001')
    submit(form)
    const key = form.getByLabelText('Chiave API')
    await waitFor(() => expect(key.getAttribute('aria-invalid')).toBe('true'))
    expect(screen.getByRole('dialog').textContent).toMatch(reason)
    expect(screen.queryByRole('status')).toBeNull()
  })

  it.each(['tanto', '-1', '0', '1e999'])('a cap of %j is stopped here: never sent', async cap => {
    const { sent } = open()
    const form = await edit(/OpenAI/)
    type(form.getByLabelText('Tetto mensile (USD)'), cap)
    submit(form)
    const field = form.getByLabelText('Tetto mensile (USD)')
    expect(field.getAttribute('aria-invalid')).toBe('true')
    expect(sent).toEqual([])
  })

  it('shows a refused model list and a failed save', async () => {
    open([listed()], { status: 400, body: { error: 'invalid', field: 'models' } })
    const form = await edit(/OpenAI/)
    submit(form)
    expect((await form.findByRole('alert')).textContent).toMatch(/modell/)
    cleanup()
    open([listed()], 'network error')
    const again = await edit(/OpenAI/)
    submit(again)
    expect((await again.findByRole('alert')).textContent).toMatch(/Riprova/)
  })
})

describe('access', () => {
  it.each<[string, Answer, RegExp]>([
    ['another role', { status: 403, body: { error: 'org_admin_required' } }, /Solo un admin org/],
    ['a failure', { status: 503 }, /Riprova/],
    ['no network', 'network error', /Riprova/],
  ])('%s sees the reason and no list', async (_, answer, reason) => {
    open([answer])
    expect((await screen.findByRole('alert')).textContent).toMatch(reason)
    expect(screen.queryByRole('table')).toBeNull()
  })

  it('an expired session leads to sign-in', async () => {
    const { visited } = open([{ status: 401 }])
    await waitFor(() => expect(visited).toEqual(['/sign-in?return=%2Fprovider-ai']))
  })
})
