import { Badge, Button, Card, Checkbox, Select, Table, TextArea } from '@learnn/brand'
import { useEffect, useState } from 'react'
import { Alert, Outcome, requestOf, type Notice, type PageProps, type Request } from './page'
import { repositoryNotice, type RepositoryRefusal } from './repository'

/** An absent field means the org default; absent `repos`, none yet. */
interface Defaults {
  model?: string
  effort?: string
  connectors?: string[]
  repos?: string[]
  defaultRepo?: string
}

interface Allowed {
  models: string[]
  efforts: string[]
  connectors: string[]
}

interface Channel {
  channelId: string
  platform: string
  defaults: Defaults
  allowed: Allowed
  editable: boolean
  staleModel: boolean
}

type Save = (channelId: string, defaults: Defaults) => void

const FAILED = 'Modifica non riuscita. Riprova tra poco.'

const list = (values: string[]) => values.join(', ') || 'nessuno'

function refusal(channelId: string, body: { error?: string; allowed?: Allowed }): string {
  const { error, allowed } = body
  if (error === 'not_allowed' && allowed)
    return `Valori non ammessi per ${channelId}. Modelli ammessi: ${list(allowed.models)}. Effort: ${list(allowed.efforts)}. Connectors: ${list(allowed.connectors)}.`
  if (error === 'channel_admin_required')
    return `Solo un admin di ${channelId} o un admin org può cambiare questi default.`
  if (error === 'unknown') return `Il canale ${channelId} non esiste più.`
  return FAILED
}

async function send(request: Request, channelId: string, defaults: Defaults): Promise<Notice> {
  try {
    const { status, body } = await request('/api/channels', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ channelId, ...defaults }),
    })
    return status === 200
      ? { ok: true, text: `Default di ${channelId} salvati. Valgono dalla prossima risposta.` }
      : (repositoryNotice(body as RepositoryRefusal) ?? {
          ok: false,
          text: refusal(channelId, body as object),
        })
  } catch {
    return { ok: false, text: FAILED }
  }
}

function useChannels(props: PageProps) {
  const [channels, setChannels] = useState<Channel[]>()
  const [unavailable, setUnavailable] = useState(false)
  const [notice, setNotice] = useState<Notice>()
  const [sending, setSending] = useState(false)
  const request = requestOf(props)

  /** A failed read keeps the last list, and with it the open panel. */
  const load = async () => {
    try {
      const { status, body } = await request('/api/channels')
      if (status === 200) setChannels((body as { channels: Channel[] }).channels)
      setUnavailable(status !== 200 && status !== 401)
    } catch {
      setUnavailable(true)
    }
  }

  useEffect(() => void load(), [])

  /** The list is read again whatever the outcome: it shows what the server has. */
  const save: Save = async (channelId, defaults) => {
    if (sending) return
    setSending(true)
    setNotice(undefined)
    const outcome = await send(request, channelId, defaults)
    await load()
    setNotice(outcome)
    setSending(false)
  }

  return { channels, unavailable, notice, setNotice, sending, save }
}

/** The channel's choice, without Connectors that are no longer enabled. */
const defaultsOf = ({ defaults, allowed }: Channel): Defaults => ({
  ...defaults,
  connectors: defaults.connectors?.filter(c => allowed.connectors.includes(c)),
})

function connectorsLabel(channel: Channel) {
  const { connectors } = defaultsOf(channel)
  return connectors ? connectors.join(', ') || 'Nessuno' : 'Tutti gli abilitati'
}

/** The allowed repositories, the default marked with `*`. */
const reposLabel = ({ defaults: { repos = [], defaultRepo } }: Channel) =>
  repos.map(repo => (repo === defaultRepo ? `${repo}*` : repo)).join(', ') || '—'

interface FieldProps {
  label: string
  unset?: string
  options: { value: string; label: string }[]
  value: string | undefined
  onChange: (value: string | undefined) => void
  disabled: boolean
}

function Field({ label, unset = 'Default org', options, value, onChange, disabled }: FieldProps) {
  return (
    <label className='flex flex-col gap-1 text-sm font-medium'>
      {label}
      <Select
        label={label}
        options={[{ value: '', label: unset }, ...options]}
        value={value ?? ''}
        onChange={next => onChange(next || undefined)}
        disabled={disabled}
      />
    </label>
  )
}

interface ConnectorsProps {
  enabled: string[]
  value: string[] | undefined
  onChange: (value: string[] | undefined) => void
  disabled: boolean
}

function Connectors({ enabled, value, onChange, disabled }: ConnectorsProps) {
  const toggle = (id: string, on: boolean) =>
    onChange(enabled.filter(c => (c === id ? on : value?.includes(c))))
  return (
    <>
      <Field
        label='Connectors'
        unset='Default org (tutti gli abilitati)'
        options={[{ value: 'custom', label: 'Personalizza' }]}
        value={value && 'custom'}
        onChange={choice => onChange(choice ? [] : undefined)}
        disabled={disabled}
      />
      {value && (
        <div role='group' aria-label='Connectors del canale' className='flex flex-col gap-2'>
          {enabled.map(id => (
            <Checkbox
              key={id}
              label={id}
              checked={value.includes(id)}
              onChange={on => toggle(id, on)}
              disabled={disabled}
            />
          ))}
          <p className='text-sm text-tag-muted'>Senza spunte il canale non usa nessun Connector.</p>
        </div>
      )}
    </>
  )
}

const same = (value: string) => ({ value, label: value })

const namesIn = (text: string) => text.split(/[\s,]+/).filter(Boolean)

interface RepositoriesProps {
  value: Pick<Defaults, 'repos' | 'defaultRepo'>
  onChange: (value: Required<Pick<Defaults, 'repos'>> & Pick<Defaults, 'defaultRepo'>) => void
  disabled: boolean
}

function Repositories({ value, onChange, disabled }: RepositoriesProps) {
  const { repos = [], defaultRepo } = value
  const [typed, setTyped] = useState('')
  // What was typed, blank lines included, while it still says the same.
  const text = namesIn(typed).join() === repos.join() ? typed : repos.join('\n')
  const type = (next: string) => {
    const names = namesIn(next)
    setTyped(next)
    onChange({ repos: names, defaultRepo: names.find(repo => repo === defaultRepo) })
  }
  return (
    <>
      <label className='flex w-full max-w-md flex-col gap-1 text-sm font-medium'>
        Repo ammessi
        <TextArea
          label='Repo ammessi'
          value={text}
          onChange={type}
          placeholder='owner/name'
          disabled={disabled}
        />
      </label>
      <p className='text-sm text-tag-muted'>
        Uno per riga, come owner/name. La GitHub App deve essere installata su ognuno.
      </p>
      <Field
        label='Repo di default'
        unset='Nessuno'
        options={repos.map(same)}
        value={defaultRepo}
        onChange={next => onChange({ repos, defaultRepo: next })}
        disabled={disabled}
      />
    </>
  )
}

function modelOptions({ allowed, defaults, staleModel }: Channel) {
  const options = allowed.models.map(same)
  if (!staleModel || !defaults.model) return options
  return [{ value: defaults.model, label: `${defaults.model} (non più disponibile)` }, ...options]
}

/** The draft restarts from the server's values when they change, in place to keep the focus. */
function useDraft(channel: Channel) {
  const view = JSON.stringify(channel)
  const [seen, setSeen] = useState(view)
  const [draft, setDraft] = useState(() => defaultsOf(channel))
  if (seen !== view) {
    setSeen(view)
    setDraft(defaultsOf(channel))
  }
  const change = (part: Defaults) => setDraft({ ...draft, ...part })
  return { draft, change }
}

function Panel({ channel, sending, save }: { channel: Channel; sending: boolean; save: Save }) {
  const { draft, change } = useDraft(channel)
  const { channelId, platform, allowed, editable, staleModel } = channel
  const disabled = !editable || sending
  return (
    <Card className='mt-6 flex flex-col items-start gap-4'>
      <h2 className='text-lg font-semibold'>Risposte in chat</h2>
      <p className='text-sm text-tag-muted'>
        {channelId} · {platform}
      </p>
      {!editable && <Badge>Sola lettura</Badge>}
      {staleModel && (
        <Alert>
          Il modello scelto non è più disponibile: il canale non risponde finché non ne viene scelto
          un altro.
        </Alert>
      )}
      <Field
        label='Modello'
        options={modelOptions(channel)}
        value={draft.model}
        onChange={model => change({ model })}
        disabled={disabled}
      />
      <Field
        label='Effort'
        options={allowed.efforts.map(same)}
        value={draft.effort}
        onChange={effort => change({ effort })}
        disabled={disabled}
      />
      <Connectors
        enabled={allowed.connectors}
        value={draft.connectors}
        onChange={connectors => change({ connectors })}
        disabled={disabled}
      />
      <h2 className='text-lg font-semibold'>Codice</h2>
      <Repositories value={draft} onChange={change} disabled={disabled} />
      {editable && (
        // aria-disabled, not disabled: a disabled button would drop the keyboard focus.
        <Button aria-disabled={sending} onClick={() => save(channelId, draft)}>
          Salva
        </Button>
      )}
    </Card>
  )
}

function ChannelName({ channelId, staleModel }: Channel) {
  return (
    <span className='flex items-center gap-2'>
      {channelId}
      {staleModel && <Badge>Modello non disponibile</Badge>}
    </span>
  )
}

export function ChannelsPage(props: PageProps) {
  const { channels, unavailable, notice, setNotice, sending, save } = useChannels(props)
  const [openId, setOpenId] = useState<string>()
  const channel = channels?.find(c => c.channelId === openId)

  const open = (channelId: string) => {
    setNotice(undefined)
    setOpenId(channelId)
  }

  const action = ({ channelId, editable }: Channel) => {
    const verb = editable ? 'Modifica' : 'Vedi'
    return (
      <Button variant='ghost' aria-label={`${verb} ${channelId}`} onClick={() => open(channelId)}>
        {verb}
      </Button>
    )
  }

  return (
    <>
      <h1 className='text-2xl font-bold'>Canali</h1>
      <p className='mt-1 text-tag-muted'>Repo ammessi e default delle risposte per canale</p>
      {unavailable && <Alert>Elenco dei canali non disponibile. Riprova tra poco.</Alert>}
      <Outcome notice={notice} />
      {channels && (
        <Card className='mt-6 flex flex-col gap-4'>
          <h2 className='text-lg font-semibold'>Canali</h2>
          <Table
            label='Canali'
            head={['Canale', 'Client', 'Repo ammessi (* default)', 'Connectors', 'Azioni']}
            rows={channels.map(c => [
              <ChannelName {...c} />,
              c.platform,
              reposLabel(c),
              connectorsLabel(c),
              action(c),
            ])}
          />
          <p className='text-sm text-tag-muted'>Il repo di default è facoltativo.</p>
        </Card>
      )}
      {channel && <Panel key={channel.channelId} channel={channel} sending={sending} save={save} />}
    </>
  )
}
