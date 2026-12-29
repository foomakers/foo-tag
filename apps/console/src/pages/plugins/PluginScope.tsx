import { Button, Checkbox, Dialog, Select } from '@learnn/brand'
import { useState } from 'react'
import { Outcome, type Notice } from '../../page'
import { labelOf, refusal, type Channel, type Plugin, type Scope, type Send } from './marketplace'

const CHOICES = [
  { value: 'off', label: 'Spento' },
  { value: 'all', label: 'Tutti i canali' },
  { value: 'channels', label: 'Canali scelti' },
]

interface PluginScopeProps {
  repo: string
  plugin: Plugin
  channels: Channel[]
  send: Send
  sending: boolean
  close: () => void
  done: (text: string) => void
}

function useScope({ repo, plugin, send, sending, done }: PluginScopeProps) {
  const { name, scope: saved } = plugin
  // A plugin that is off opens on the choice that turns it on.
  const [choice, setChoice] = useState(
    Array.isArray(saved) ? 'channels' : saved === 'off' ? 'all' : saved,
  )
  const [chosen, setChosen] = useState<string[]>(Array.isArray(saved) ? saved : [])
  const [refused, setRefused] = useState<Notice>()

  const toggle = (id: string, on: boolean) =>
    setChosen(ids => (on ? [...ids, id] : ids.filter(i => i !== id)))
  const save = async () => {
    if (sending) return
    if (choice === 'channels' && !chosen.length)
      return setRefused({ ok: false, text: 'Scegli almeno un canale, oppure spegni il plugin.' })
    setRefused(undefined)
    const scope = choice === 'channels' ? chosen : (choice as Scope)
    const change = { repo, plugin: name, scope }
    const { status, body } = await send('PUT', '/api/marketplaces/plugins', change)
    if (status !== 200) return setRefused(refusal(body, repo))
    done(`${name} salvato. Vale per le prossime sandbox.`)
  }
  return { choice, setChoice, chosen, toggle, refused, save }
}

export function PluginScope(props: PluginScopeProps) {
  const { plugin, channels, sending, close } = props
  const { choice, setChoice, chosen, toggle, refused, save } = useScope(props)
  const linked = channels.map(c => c.id)
  const ids = [...linked, ...chosen.filter(id => !linked.includes(id))]
  return (
    <Dialog title={plugin.name} closeLabel='Annulla' onClose={close}>
      <div className='flex flex-col gap-4'>
        <p className='text-sm text-tag-muted'>
          In caso di conflitto di nome vale la skill del repository.
        </p>
        <label className='flex flex-col gap-1 text-sm font-medium'>
          Attivazione
          <Select label='Attivazione' options={CHOICES} value={choice} onChange={setChoice} />
        </label>
        {choice === 'channels' && (
          <fieldset className='flex flex-col gap-2'>
            <legend className='mb-2 text-sm font-medium'>Canali</legend>
            {ids.map(id => (
              <Checkbox
                key={id}
                label={labelOf(channels, id)}
                checked={chosen.includes(id)}
                onChange={on => toggle(id, on)}
              />
            ))}
          </fieldset>
        )}
        <Button aria-disabled={sending} onClick={save}>
          Salva
        </Button>
      </div>
      <Outcome notice={refused} />
    </Dialog>
  )
}
