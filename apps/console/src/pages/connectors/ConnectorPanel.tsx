import { Card, Checkbox, Select, Switch, Table } from '@learnn/brand'
import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { FAILED, keyError } from '../keys'
import { KeyField, SettingsForm } from '../SettingsForm'
import { Alert } from '../SettingsPage'
import type { Refusal, SaveResult } from '../useSettings'
import { connectorName, type Connector, type Tool } from './connector'

function otherError({ error, field }: Refusal): string {
  if (error === 'no_tools') return 'Il server non espone nessuno dei tool previsti: non salvato.'
  if (field === 'tools' || field === 'channels')
    return 'L’elenco di tool o canali non è più quello del server: ricarica la pagina.'
  return FAILED
}

/** A catalog tool has a fixed type; the admin sets the type of a custom server's. */
function toolRow({ preset }: Connector, tool: Tool, change: (over: Partial<Tool>) => void) {
  const kind = tool.read ? 'lettura' : 'scrittura'
  return [
    tool.name,
    preset ? (
      <span className={tool.read ? undefined : 'font-bold'}>{kind}</span>
    ) : (
      <Select
        label={`Tipo di ${tool.name}`}
        options={['lettura', 'scrittura'].map(value => ({ value, label: value }))}
        value={kind}
        onChange={value => change({ read: value === 'lettura' })}
      />
    ),
    <Checkbox
      label={`Abilita ${tool.name}`}
      hideLabel
      checked={tool.enabled}
      onChange={enabled => change({ enabled })}
    />,
  ]
}

interface ChannelsProps {
  all: string[]
  chosen: string[]
  change: (channels: string[]) => void
}

function Channels({ all, chosen, change }: ChannelsProps) {
  return (
    <fieldset className='flex flex-wrap gap-4'>
      <legend className='mb-2 text-sm font-semibold'>Canali</legend>
      {all.map(id => (
        <Checkbox
          key={id}
          label={id}
          checked={chosen.includes(id)}
          onChange={on => change(all.filter(c => (c === id ? on : chosen.includes(c))))}
        />
      ))}
      {!all.length && <p className='text-sm text-tag-muted'>Nessun canale configurato.</p>}
    </fieldset>
  )
}

/** The opened Connector takes focus: it appears below the cards. */
function Panel({ title, children }: { title: string; children: ReactNode }) {
  const id = useId()
  const heading = useRef<HTMLHeadingElement>(null)
  useEffect(() => heading.current?.focus(), [])
  return (
    <section aria-labelledby={id} className='mt-6'>
      <Card className='flex flex-col gap-4'>
        <h2 id={id} ref={heading} tabIndex={-1} className='text-lg font-semibold outline-none'>
          {title}
        </h2>
        {children}
      </Card>
    </section>
  )
}

interface ConnectorPanelProps {
  connector: Connector
  channels: string[]
  sending: boolean
  save: (change: object) => Promise<SaveResult>
}

export function ConnectorPanel({ connector, channels, sending, save }: ConnectorPanelProps) {
  const [on, setOn] = useState(connector.on || !connector.key)
  const [key, setKey] = useState('')
  const [tools, setTools] = useState(connector.tools)
  const [chosen, setChosen] = useState(connector.channels)
  const [refusal, setRefusal] = useState<Refusal>()
  const wrongKey = refusal && keyError(refusal, connector.key)

  const submit = async () => {
    const { id } = connector
    const result = await save({ id, on, tools, channels: chosen, ...(key && { key }) })
    if (!result.ok) setRefusal(result.refusal)
  }

  return (
    <Panel title={`${connectorName(connector)} · tool e permessi`}>
      {refusal && !wrongKey && <Alert>{otherError(refusal)}</Alert>}
      <SettingsForm sending={sending} submit={submit}>
        {connector.url && <p className='text-sm text-tag-muted'>{connector.url}</p>}
        <Switch label='Attivo' checked={on} onChange={setOn} />
        <KeyField
          label='Chiave di servizio'
          current={connector.key}
          error={wrongKey}
          value={key}
          onChange={setKey}
        />
        <Table
          label='Tool'
          head={['Tool', 'Tipo', 'Abilitato']}
          rows={tools.map(tool =>
            toolRow(connector, tool, over =>
              setTools(tools.map(t => (t === tool ? { ...t, ...over } : t))),
            ),
          )}
        />
        <Channels all={channels} chosen={chosen} change={setChosen} />
      </SettingsForm>
    </Panel>
  )
}
