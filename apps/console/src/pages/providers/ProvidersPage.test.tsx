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
