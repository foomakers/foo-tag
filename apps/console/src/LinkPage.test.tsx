import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { App } from './App'

afterEach(cleanup)

type Answer = { status: number; body?: unknown } | 'network error'
const user = { id: 'U0123', platform: 'Slack' }
const preview = 'POST /api/link/preview'
const confirm = 'POST /api/link/confirm'

function open(answers: Record<string, Answer>, path = '/link#ftl1.a.b') {
  const bodies: Record<string, unknown> = {}
  const visited: string[] = []
  const fetch = async (url: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const call = `${init?.method ?? 'GET'} ${String(url)}`
    if (init?.body) bodies[call] = JSON.parse(String(init.body))
    const answer =
      call === 'GET /api/session' && !answers[call]
        ? { status: 200, body: { user: { email: 'ada@example.com', name: 'Ada Rossi' } } }
        : answers[call]
    if (!answer || answer === 'network error') throw new TypeError('Failed to fetch')
    return new Response(answer.body ? JSON.stringify(answer.body) : null, { status: answer.status })
  }
  render(<App path={path} fetch={fetch} navigate={url => void visited.push(url)} />)
  return { bodies, visited }
}
const button = () => screen.queryByRole('button', { name: 'Conferma utente chat' })

describe('link page (AC2, AC3)', () => {
  it('names the chat user and both accounts, then sends the user back to the chat', async () => {
    const { bodies } = open({
      [preview]: { status: 200, body: { status: 'confirm', user } },
      [confirm]: { status: 200, body: { status: 'sent', user } },
    })
    fireEvent.click(await screen.findByRole('button', { name: 'Conferma utente chat' }))
    const main = screen.getByRole('main')
    expect(screen.getByRole('heading', { level: 1, name: 'Collega identità' })).toBeDefined()
    expect(main.textContent).toMatch(/ada@example\.com/)
    expect(main.textContent).toMatch(/U0123.*Slack/)
    expect((await screen.findByRole('status')).textContent).toMatch(/chat/i)
    expect(button()).toBeNull()
    expect(bodies[preview]).toEqual({ token: 'ftl1.a.b' })
    expect(bodies[confirm]).toEqual({ token: 'ftl1.a.b' })
  })

  it('offers a way out that links nothing', async () => {
    open({ [preview]: { status: 200, body: { status: 'confirm', user } } })
    const cancel = await screen.findByRole('link', { name: 'Annulla' })
    expect(cancel.getAttribute('href')).toBe('/')
  })

  it('says when the account is already linked and asks nothing', async () => {
    open({ [preview]: { status: 200, body: { status: 'linked', user } } })
    expect((await screen.findByRole('status')).textContent).toMatch(/già collegat/i)
    expect(button()).toBeNull()
  })

  it.each<[string, Answer]>([
    ['invalid', { status: 400, body: { error: 'invalid_link' } }],
    ['taken by another link', { status: 409, body: { error: 'already_linked' } }],
    ['unavailable', { status: 503, body: { error: 'unavailable' } }],
    ['unreachable', 'network error'],
  ])(
    'asks to request a new link when it is %s, before or after the confirm',
    async (_, refused) => {
      open({ [preview]: refused })
      expect((await screen.findByRole('alert')).textContent).toMatch(/nuovo link/)
      expect(button()).toBeNull()
      cleanup()
      open({ [preview]: { status: 200, body: { status: 'confirm', user } }, [confirm]: refused })
      fireEvent.click(await screen.findByRole('button', { name: 'Conferma utente chat' }))
      expect((await screen.findByRole('alert')).textContent).toMatch(/nuovo link/)
      expect(button()).toBeNull()
    },
  )

  it('tells a double link apart: that one needs an unlink first', async () => {
    open({ [preview]: { status: 409, body: { error: 'already_linked' } } })
    expect((await screen.findByRole('alert')).textContent).toMatch(/unlink/)
  })

  it('signs in first and comes back to the same link', async () => {
    const { visited } = open({ 'GET /api/session': { status: 401 } })
    await waitFor(() => expect(visited).toEqual(['/sign-in?return=%2Flink%23ftl1.a.b']))
  })

  it('goes to sign-in when the session ends on the page', async () => {
    const { visited } = open({ [preview]: { status: 401 } })
    await waitFor(() => expect(visited).toEqual(['/sign-in?return=%2Flink%23ftl1.a.b']))
  })
})
