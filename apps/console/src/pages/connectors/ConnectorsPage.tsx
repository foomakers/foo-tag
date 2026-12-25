import { Badge, Button, Card } from '@learnn/brand'
import { useState } from 'react'
import { GitHubAppSection } from '../github-app/GitHubAppSection'
import { NEW_KEY } from '../keys'
import { SettingsPage } from '../SettingsPage'
import { useSettings, type PageProps } from '../useSettings'
import { AddServer } from './AddServer'
import { connectorName, stateOf, summary, type Connector } from './connector'
import { ConnectorPanel } from './ConnectorPanel'

interface Connectors {
  connectors: Connector[]
  channels: string[]
}

const SAVED = 'Connector salvato. Vale dalla prossima richiesta nei canali scelti.'
const ADDED =
  'Server aggiunto. I suoi tool sono spenti e contano come scrittura: segna quelli di lettura, abilitali e scegli i canali.'

function ConnectorCard({ connector, open }: { connector: Connector; open: () => void }) {
  const { label, action, ...badge } = stateOf(connector)
  const name = connectorName(connector)
  return (
    <article>
      <Card className='flex h-full flex-col items-start gap-3'>
        <h2 className='text-lg font-semibold'>{name}</h2>
        <Badge {...badge}>{label}</Badge>
        <p>{summary(connector)}</p>
        <Button
          variant={action === 'Aggiorna chiave' ? 'primary' : 'ghost'}
          aria-label={`${action}: ${name}`}
          onClick={open}>
          {action}
        </Button>
      </Card>
    </article>
  )
}

function useConnectors(props: PageProps) {
  const { state, sending, save } = useSettings<Connectors>('/api/connectors', props)
  /** `version` starts the panel afresh from the list read after a save. */
  const [opened, setOpened] = useState({ id: '', version: 0 })
  const [adding, setAdding] = useState(false)
  const [notice, setNotice] = useState<string>()

  const open = (id: string) => {
    setNotice(undefined)
    setOpened({ id, version: 0 })
  }
  const submit = async (change: object) => {
    const result = await save(change)
    if (result.ok) {
      setNotice('key' in change ? `${SAVED} ${NEW_KEY}` : SAVED)
      setOpened(o => ({ ...o, version: o.version + 1 }))
    }
    return result
  }
  const add = async (change: { id: string }) => {
    const result = await save(change)
    if (result.ok) {
      setAdding(false)
      open(change.id)
      setNotice(ADDED)
    }
    return result
  }

  const adder = { sending, save: add, close: () => setAdding(false) }
  return { state, sending, notice, opened, open, submit, setAdding, adder: adding && adder }
}

export function ConnectorsPage(props: PageProps) {
  const { state, sending, notice, opened, open, submit, setAdding, adder } = useConnectors(props)
  return (
    <SettingsPage
      title='Connectors'
      subtitle='Servizi collegati tramite MCP, con chiavi condivise'
      state={state}
      notice={notice}
      action={() => <Button onClick={() => setAdding(true)}>+ Server MCP</Button>}>
      {({ connectors, channels }) => (
        <>
          <GitHubAppSection {...props} />
          <div className='mt-6 grid gap-4 sm:grid-cols-2 xl:grid-cols-3'>
            {connectors.map(c => (
              <ConnectorCard key={c.id} connector={c} open={() => open(c.id)} />
            ))}
          </div>
          {connectors
            .filter(c => c.id === opened.id)
            .map(connector => (
              <ConnectorPanel
                key={`${connector.id} ${opened.version}`}
                {...{ connector, channels, sending }}
                save={submit}
              />
            ))}
          {adder && <AddServer {...adder} />}
        </>
      )}
    </SettingsPage>
  )
}
