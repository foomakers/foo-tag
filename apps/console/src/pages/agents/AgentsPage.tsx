import { Badge, Button, Card, Table } from '@learnn/brand'
import { useState } from 'react'
import { Alert } from '../SettingsPage'
import { useSettings, type PageProps } from '../useSettings'

const states = {
  off: { label: 'Spento', action: 'install', button: 'Installa' },
  installing: { label: 'Installazione in corso', action: 'reload', button: 'Aggiorna' },
  active: { label: 'Attivo', action: 'disable', button: 'Disattiva' },
  failed: { label: 'Errore', action: 'retry', button: 'Riprova' },
}

interface Agent {
  id: 'pi' | 'claude-code'
  version: string
  default: boolean
  state: keyof typeof states
  reason?: string
  outdated?: boolean
}

function detail({ state, reason, outdated, version }: Agent) {
  if (outdated)
    return `Versione precedente. Disattiva e reinstalla per usare la versione ${version}.`
  if (state !== 'failed') return
  if (reason === 'Runner dispatch failed') return 'Invio della richiesta al runner non riuscito.'
  if (reason === 'Version check failed') return 'Verifica della versione non riuscita.'
  if (reason === 'Installation timed out') return 'Tempo per l’installazione scaduto.'
  return 'Creazione dell’immagine non riuscita.'
}

function row(agent: Agent, sending: boolean, change: (agent: Agent) => void) {
  const { label, button } = states[agent.state]
  const name = agent.id === 'pi' ? 'pi.dev' : 'Claude Code'
  const message = sending && !agent.default ? 'Richiesta in corso…' : detail(agent)
  return [
    <>
      {name} {agent.default && <Badge variant='secondary'>default</Badge>}
      {agent.id === 'claude-code' && (
        <p className='mt-1 text-tag-muted'>Chiave API Anthropic dell’organizzazione</p>
      )}
    </>,
    <div aria-live='polite'>
      <Badge variant={agent.state === 'active' && !agent.outdated ? 'secondary' : 'default'}>
        {label}
      </Badge>
      {message && <p className='mt-1'>{message}</p>}
    </div>,
    !agent.default && (
      <Button
        variant='ghost'
        aria-label={`${button} ${name}`}
        aria-disabled={sending}
        onClick={() => change(agent)}>
        {button}
      </Button>
    ),
  ]
}

export function useAgents(props: PageProps) {
  const { state, sending, save, reload } = useSettings<{ agents: Agent[] }>('/api/agents', props)
  const [error, setError] = useState<string>()
  const change = async ({ id, state }: Agent) => {
    if (sending) return
    setError(undefined)
    const { action } = states[state]
    if (action === 'reload') return reload()
    const result = await save({ id, action })
    if (result.ok) return
    if (result.refusal.error === 'invalid_transition') return reload()
    setError(
      result.refusal.error === 'org_admin_required'
        ? 'Solo un admin org può modificare gli agent.'
        : 'Modifica non riuscita. Riprova tra poco.',
    )
  }
  return { state, sending, change, error }
}

export function AgentsSection({ state, sending, change, error }: ReturnType<typeof useAgents>) {
  if (state === 'forbidden') return null
  if (state === 'unavailable') return <Alert>Elenco agent non disponibile. Riprova tra poco.</Alert>
  if (state === 'loading')
    return (
      <p role='status' className='mt-6'>
        Caricamento agent…
      </p>
    )
  return (
    <Card className='mt-6 flex flex-col gap-4'>
      <h2 className='text-lg font-semibold'>Agents installati</h2>
      {error && <Alert>{error}</Alert>}
      <Table
        label='Agents installati'
        head={['Agent', 'Stato', 'Azioni']}
        rows={state.agents.map(agent => row(agent, sending, change))}
      />
      <p className='text-sm text-tag-muted'>
        Managed Agents non richiede installazione.{' '}
        <a className='font-medium underline' href='/ambienti'>
          Vai agli ambienti
        </a>
      </p>
    </Card>
  )
}
