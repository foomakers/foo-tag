import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { App } from '../../App'
import { fakeApi, type Answer } from '../fakeApi'

afterEach(cleanup)

const pi = { id: 'pi', version: '1.4.0', default: true, state: 'active' }
const id = 'claude-code'
const listed = (state: string, extra = {}): Answer => ({
  status: 200,
  body: { agents: [pi, { id, version: '2.1.358', default: false, state, ...extra }] },
})
const saved = { status: 200, body: { status: 'saved' } }
const denied = { status: 403, body: { error: 'org_admin_required' } }
const off = listed('off')

function open(lists: Answer[], write: Answer = saved) {
  const { fetch, sent } = fakeApi('/api/agents', lists, write)
  const visited: string[] = []
  render(<App path='/plugins' fetch={fetch} navigate={url => void visited.push(url)} />)
  return { sent, visited }
}

const claude = () => screen.findByRole('row', { name: /Claude Code/ })
const action = (name: RegExp) => screen.findByRole('button', { name })

describe('Plugins e Agents', () => {
  it('shows a loading state until the catalogue arrives', async () => {
    const { fetch } = fakeApi('/api/agents', [off], saved)
    const pending = Promise.withResolvers<void>()
    const delayed: typeof fetch = async (url, init) => {
      if (url === '/api/agents') await pending.promise
      return fetch(url, init)
    }
    render(<App path='/plugins' fetch={delayed} navigate={() => {}} />)
    expect((await screen.findByRole('status')).textContent).toMatch(/caricamento/i)
    expect(screen.queryByRole('table')).toBeNull()
    pending.resolve()
    await claude()
    expect(screen.queryByText(/caricamento/i)).toBeNull()
  })

  it('shows only Docker agents and protects the active default', async () => {
    open([off])
    const table = within(await screen.findByRole('table', { name: 'Agents installati' }))
    const name = 'Plugins e Agents'
    expect(screen.getByRole('heading', { level: 1, name })).toBeDefined()
    expect(screen.getByRole('link', { name, current: 'page' }).getAttribute('href')).toBe(
      '/plugins',
    )
    expect(screen.getByRole('heading', { name: 'Agents installati' })).toBeDefined()
    const primary = table.getByRole('row', { name: /pi\.dev/ })
    expect(primary.textContent).toMatch(/default/i)
    expect(primary.textContent).toMatch(/attivo/i)
    expect(within(primary).queryByRole('button')).toBeNull()
    expect(table.queryByRole('row', { name: /Managed Agents/ })).toBeNull()
    const row = await claude()
    expect(row.textContent).toMatch(/spento/i)
    expect(row.textContent).toMatch(/chiave API|API key/i)
    expect(within(row).getByRole('button', { name: /Installa/ })).toBeDefined()
  })

  it('submits one install, shows progress and refreshes the build result', async () => {
    const { sent } = open([off, listed('installing'), listed('active')])
    const install = await action(/Installa/)
    fireEvent.click(install)
    fireEvent.click(install)
    const building = await screen.findByRole('row', { name: /installazione in corso/i })
    expect(
      within(building).queryByRole('button', { name: /Installa|Riprova|Disattiva/ }),
    ).toBeNull()
    const refresh = screen.queryByRole('button', { name: /Aggiorna/ })
    if (refresh) fireEvent.click(refresh)
    await screen.findByRole('button', { name: /Disattiva/ }, { timeout: 4000 })
    expect((await claude()).textContent).toMatch(/attivo/i)
    expect(sent).toEqual([{ id, action: 'install' }])
  })

  it('explains the failed build, retries, then turns off the active agent', async () => {
    const failed = listed('failed', { reason: 'Image build failed' })
    const { sent } = open([failed, listed('active'), off])
    expect((await claude()).textContent).toMatch(/errore|fallit/i)
    expect((await claude()).textContent).toMatch(/immagine/i)
    fireEvent.click(await action(/Riprova/))
    fireEvent.click(await action(/Disattiva/))
    await action(/Installa/)
    expect((await claude()).textContent).toMatch(/spento/i)
    expect(sent).toEqual([
      { id, action: 'retry' },
      { id, action: 'disable' },
    ])
  })

  it.each([
    ['Runner dispatch failed', /invio|coda|runner/i],
    ['Version check failed', /versione/i],
  ] as const)('explains %s in Italian', async (reason, message) => {
    open([listed('failed', { reason })])
    const row = await claude()
    expect(row.textContent).toMatch(message)
    expect(row.textContent).not.toContain(reason)
    expect(within(row).getByRole('button', { name: /Riprova/ })).toBeDefined()
  })

  it('explains how to replace an older active image without updating automatically', async () => {
    const { sent } = open([listed('active', { outdated: true })])
    const row = await claude()
    expect(row.textContent).toMatch(/disattiv.*install/i)
    expect(within(row).getByRole('button', { name: /Disattiva/ })).toBeDefined()
    expect(sent).toEqual([])
  })

  it('denies a non-admin access to the list and actions', async () => {
    open([denied])
    expect((await screen.findByRole('alert')).textContent).toMatch(/admin org/i)
    expect(screen.queryByRole('table')).toBeNull()
    expect(screen.queryByRole('button', { name: /Installa|Disattiva|Riprova/ })).toBeNull()
  })

  it('returns to the requested page after signing in again', async () => {
    const { visited } = open([{ status: 401 }])
    await waitFor(() => expect(visited).toEqual(['/sign-in?return=%2Fplugins']))
  })

  it('keeps the last confirmed state if installation is unavailable', async () => {
    open([off], { status: 503, body: { error: 'unavailable' } })
    fireEvent.click(await action(/Installa/))
    expect((await screen.findByRole('alert')).textContent).toMatch(/riprova/i)
    expect((await claude()).textContent).toMatch(/spento/i)
  })
})
