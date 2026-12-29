import { Button, Callout, Dialog, Select, TextField } from '@learnn/brand'
import { useRef, useState } from 'react'
import type { Request } from '../page'
import { channelName, CLIENTS, FAILED, send, type Client } from './channel'

const HINTS: Record<Client, string> = {
  slack: 'Ad esempio C0123456789. Il bot deve già essere nel canale.',
  telegram: 'Ad esempio -1001234567890. Il bot deve già essere nel gruppo.',
}

const REFUSALS: Record<string, string> = {
  bad_id: 'ID non valido per questo client.',
  unknown_channel: 'Canale non trovato. Se è privato, invita prima il bot.',
  not_member: 'Il bot non è nel canale: invitalo e riprova.',
  unreachable: 'Il client non risponde. Riprova tra poco.',
  already_linked: 'Questo canale è già collegato.',
  org_admin_required: 'Solo un admin org può collegare un canale.',
}

function refusal({ error, scope }: Record<string, unknown>): string {
  if (error === 'missing_scope') return `All’app del bot manca un permesso: ${scope}.`
  return REFUSALS[String(error)] ?? FAILED
}

interface LinkDialogProps {
  clients: Client[]
  request: Request
  close: () => void
  linked: (channel: { channelId: string; label: string }) => void
}

/** Two steps: the server finds the name, then the admin confirms. Any change starts over, dropping a late answer. */
function useLink({ clients, request, linked }: LinkDialogProps) {
  const [client, setClient] = useState(clients[0] ?? 'slack')
  const [id, setId] = useState('')
  const [name, setName] = useState<string>()
  const [error, setError] = useState<string>()
  const [sending, setSending] = useState(false)
  const edits = useRef(0)
  const channel = { client, channelId: id.trim() }
  const label = channelName({ ...channel, name, platform: CLIENTS[client] })

  const edit = (change: () => void) => {
    edits.current++
    change()
    setName(undefined)
    setError(undefined)
  }
  const ask = async (step: 'lookup' | 'link') => {
    if (sending) return
    const asked = edits.current
    setSending(true)
    setError(undefined)
    const { status, body } = await send(request, 'POST', `/api/channels/${step}`, channel)
    setSending(false)
    if (status === 200 && step === 'link') linked({ channelId: channel.channelId, label })
    else if (asked !== edits.current) return
    else if (status !== 200) setError(refusal(body))
    else setName(String(body['name']))
  }
  return {
    client,
    setClient,
    id,
    setId,
    found: name !== undefined,
    label,
    error,
    sending,
    edit,
    ask,
  }
}

export function LinkDialog(props: LinkDialogProps) {
  const link = useLink(props)
  const { client, id, found, label, error, sending, edit, ask } = link
  return (
    <Dialog title='Collega canale' closeLabel='Annulla' error={error} onClose={props.close}>
      <form
        className='flex flex-col gap-4'
        onSubmit={e => {
          e.preventDefault()
          void ask('lookup')
        }}>
        <label className='flex flex-col gap-1 text-sm font-medium'>
          Client
          <Select
            label='Client'
            options={props.clients.map(value => ({ value, label: CLIENTS[value] }))}
            value={client}
            onChange={value => edit(() => link.setClient(value as Client))}
          />
        </label>
        <TextField
          label='ID canale'
          hint={HINTS[client]}
          required
          value={id}
          onChange={value => edit(() => link.setId(value))}
        />
        <Button type='submit' aria-disabled={sending}>
          Verifica nome
        </Button>
        {found && (
          <>
            <div role='status'>
              <Callout>{`${CLIENTS[client]} · ${label}`}</Callout>
            </div>
            <Button aria-disabled={sending} onClick={() => ask('link')}>
              Conferma collegamento
            </Button>
          </>
        )}
      </form>
    </Dialog>
  )
}
