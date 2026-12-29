import { Badge, Button, Card, Select, TextField } from '@learnn/brand'
import { useEffect, useState, type ReactNode } from 'react'
import { providerName } from './dashboard/format'
import { Alert, Outcome, requestOf, type Notice, type PageProps } from './page'
import { subscriptionRefusal } from './pages/providers/provider'

type AgentId = 'pi' | 'managed-agents' | 'claude-code'

/** The field that does not fit, and what it may be. */
interface Constraint {
  field: 'agent' | 'provider' | 'model'
  allowed: string[]
}

type Level = 'none' | 'allowlist' | 'open'

interface Environment {
  id: string
  name: string
  agent: AgentId
  provider: string
  model: string
  effort?: string
  setupScript: string
  variables: { name: string; value: string }[]
  /** Absent: saved before network rules, or without them. */
  network?: { level: Level; domains?: string[] }
  /** pi only; absent: the default. */
  autoStopMinutes?: number
  orgDefault: boolean
  invalid?: Constraint
}

type Agents = Partial<Record<AgentId, { provider: string; models: string[] }[]>>

interface List {
  environments: Environment[]
  agents: Agents
  efforts: string[]
  editable: boolean
}

/**
 * The form's values; `variables` is one `NAME=value` per line, an empty effort is no effort, an
 * empty network is no rules.
 */
interface Draft {
  name: string
  agent: AgentId
  provider: string
  model: string
  effort: string
  setupScript: string
  variables: string
  network: Level | ''
  /** Separated by commas, spaces or lines. */
  domains: string
  /** As typed: the server judges it. */
  autoStopMinutes: string
}

interface Reply {
  /** 0: no answer. */
  status: number
  body: {
    error?: string
    field?: string
    index?: number
    variable?: string
    rule?: string
    allowed?: string[]
  }
}

type Send = (url: string, body: object) => Promise<Reply | undefined>

const AGENTS: Record<AgentId, string> = {
  pi: 'pi',
  'managed-agents': 'Managed Agents',
  'claude-code': 'Claude Code',
}
const agentName = (id: string) => AGENTS[id as AgentId] ?? id
const LABELS: Record<string, string> = {
  name: 'Nome',
  agent: 'Agent',
  provider: 'Provider',
  model: 'Modello di default',
  effort: 'Effort',
  network: 'Rete',
  domains: 'Domini consentiti',
  setupScript: 'Script di setup',
  variables: 'Variabili (non segrete)',
  autoStopMinutes: 'Auto-stop (minuti)',
}
const LEVELS: Record<Level, string> = { none: 'Nessuna', allowlist: 'Limitata', open: 'Completa' }
const DEFAULT_AUTO_STOP = 30
const FAILED = 'Modifica non riuscita. Riprova tra poco.'
const REFUSALS: Record<string, string> = {
  org_admin_required: 'Solo un admin org può modificare gli ambienti.',
  unknown: 'L’ambiente non esiste più.',
  name_taken: 'Esiste già un ambiente con questo nome.',
}

const variablesOf = (text: string) =>
  text
    .split('\n')
    .filter(line => line.trim())
    .map(line => {
      const [name = '', ...value] = line.split('=')
      return { name, value: value.join('=') }
    })

const domainsOf = (text: string) => text.split(/[\s,]+/).filter(Boolean)

function notAllowed({ field, allowed }: Constraint) {
  if (field === 'agent')
    return `Agent non disponibile. Ammessi: ${allowed.map(agentName).join(', ') || 'nessuno'}.`
  const [label, values] =
    field === 'provider' ? ['Provider', allowed.map(providerName)] : ['Modello', allowed]
  return `${label} non ammesso. Ammessi: ${values.join(', ') || 'nessuno'}.`
}

function secret({ field = '', variable, rule }: Reply['body']) {
  if (!variable) return `${LABELS[field]}: sembra contenere un segreto. Toglilo e riprova.`
  const part = rule === 'name' ? 'il nome' : 'il valore'
  return `${variable}: ${part} sembra quello di un segreto. Qui vanno solo valori non segreti.`
}

function invalidField({ field = '', index }: Reply['body'], { variables, domains }: Draft) {
  if (field === 'network')
    return index === undefined
      ? 'Specifica da 1 a 50 domini.'
      : `Dominio ${domainsOf(domains)[index]} non valido: solo nomi come github.com o *.github.com.`
  if (field === 'autoStopMinutes')
    return `Valore non valido: ${LABELS[field]}. Serve un numero intero da 0 a 240.`
  if (field !== 'variables' || index === undefined)
    return `Valore non valido: ${LABELS[field] ?? 'controlla i campi'}.`
  const name = variablesOf(variables)[index]?.name
  return `Variabile ${name} non valida: nel nome solo lettere, cifre e _, senza ripetizioni.`
}

function refusal({ body }: Reply, draft: Draft): string {
  const { error = '', field, allowed } = body
  if (error === 'secret') return secret(body)
  if (error === 'invalid_field') return invalidField(body, draft)
  if (error === 'not_allowed' && allowed)
    return notAllowed({ field: field as Constraint['field'], allowed })
  return subscriptionRefusal(error) ?? REFUSALS[error] ?? FAILED
}

function useEnvironments(props: PageProps) {
  const [list, setList] = useState<List>()
  const [unavailable, setUnavailable] = useState(false)
  const [sending, setSending] = useState(false)
  const request = requestOf(props)

  /** A failed read keeps the last list. */
  const load = async () => {
    try {
      const { status, body } = await request('/api/environments')
      if (status === 200) setList(body as List)
      setUnavailable(status !== 200 && status !== 401)
    } catch {
      setUnavailable(true)
    }
  }

  useEffect(() => void load(), [])

  const put = async (url: string, body: object): Promise<Reply> => {
    try {
      const reply = await request(url, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      return reply as Reply
    } catch {
      return { status: 0, body: {} }
    }
  }

  /** `undefined`: another change is still being sent. A success reads the list again. */
  const send: Send = async (url, body) => {
    if (sending) return undefined
    setSending(true)
    const reply = await put(url, body)
    if (reply.status === 200) await load()
    setSending(false)
    return reply
  }

  return { list, unavailable, sending, send }
}

const networkDraft = ({ network }: Environment) => ({
  network: network?.level ?? ('' as const),
  domains: network?.domains?.join(', ') ?? '',
})

function draftOf(environment: Environment | undefined, agents: Agents): Draft {
  if (!environment) {
    const first = agents.pi?.[0]
    const model = first?.models[0] ?? ''
    const provider = first?.provider ?? ''
    const empty = { name: '', effort: '', setupScript: '', variables: '', domains: '' }
    return {
      ...empty,
      agent: 'pi',
      provider,
      model,
      network: 'none',
      autoStopMinutes: String(DEFAULT_AUTO_STOP),
    }
  }
  const { name, agent, provider, model, effort = '', setupScript } = environment
  return {
    ...{ name, agent, provider, model, effort, setupScript },
    variables: environment.variables.map(v => `${v.name}=${v.value}`).join('\n'),
    ...networkDraft(environment),
    autoStopMinutes: String(environment.autoStopMinutes ?? DEFAULT_AUTO_STOP),
  }
}

/** Provider and model move to the first allowed one when the current is not. */
function fit(draft: Draft, agents: Agents): Draft {
  const choices = agents[draft.agent] ?? []
  const choice = choices.find(c => c.provider === draft.provider) ?? choices[0]
  if (!choice) return draft
  const model = choice.models.includes(draft.model) ? draft.model : (choice.models[0] ?? '')
  return { ...draft, provider: choice.provider, model }
}

const minutesOf = (text: string) => (/^\d+$/.test(text.trim()) ? Number(text) : text)

const networkOf = (level: Level, domains: string) =>
  level === 'allowlist' ? { level, domains: domainsOf(domains) } : { level }

const bodyOf = (
  { effort, variables, network, domains, autoStopMinutes, ...draft }: Draft,
  id: string | undefined,
) => ({
  ...draft,
  ...(draft.agent === 'pi' && { autoStopMinutes: minutesOf(autoStopMinutes) }),
  ...(id && { id }),
  ...(effort && { effort }),
  ...(draft.agent !== 'claude-code' && network && { network: networkOf(network, domains) }),
  variables: variablesOf(variables),
})

/** The allowed values, and the current one when it is not among them. */
function options(allowed: string[], current: string, label: (value: string) => string) {
  const all = allowed.map(value => ({ value, label: label(value) }))
  if (allowed.includes(current)) return all
  return [{ value: current, label: `${label(current)} (non più disponibile)` }, ...all]
}

function Field({ name, children }: { name: string; children: ReactNode }) {
  return (
    <label className='flex flex-col gap-1 text-sm font-medium'>
      {LABELS[name]}
      {children}
    </label>
  )
}

interface FieldsProps {
  draft: Draft
  change: (part: Partial<Draft>) => void
  disabled: boolean
  marked: string | undefined
}

function Choices({ draft, change, disabled, marked, list }: FieldsProps & { list: List }) {
  const choices = list.agents[draft.agent] ?? []
  const providers = choices.map(c => c.provider)
  const models = choices.find(c => c.provider === draft.provider)?.models ?? []
  const select = (name: keyof Draft, values: { value: string; label: string }[], bad = false) => (
    <Field name={name}>
      <Select
        label={LABELS[name]!}
        options={values}
        value={draft[name]}
        invalid={bad || marked === name}
        onChange={value => change({ [name]: value })}
        disabled={disabled}
      />
    </Field>
  )
  const agents = Object.keys(list.agents)
  const efforts = list.efforts.map(value => ({ value, label: value }))
  return (
    <>
      {select('agent', options(agents, draft.agent, agentName), !agents.includes(draft.agent))}
      {select(
        'provider',
        options(providers, draft.provider, providerName),
        !providers.includes(draft.provider),
      )}
      {select(
        'model',
        options(models, draft.model, id => id),
        !models.includes(draft.model),
      )}
      {select('effort', [{ value: '', label: 'Default del provider' }, ...efforts])}
    </>
  )
}

function Text({
  name,
  multiline = false,
  draft,
  change,
  disabled,
  marked,
}: FieldsProps & { name: 'name' | 'setupScript' | 'variables' | 'domains'; multiline?: boolean }) {
  return (
    <TextField
      label={LABELS[name]!}
      value={draft[name]}
      onChange={value => change({ [name]: value })}
      disabled={disabled}
      invalid={marked === name}
      multiline={multiline}
    />
  )
}

function Network({
  environment,
  ...fields
}: FieldsProps & { environment: Environment | undefined }) {
  const { draft, change, disabled, marked } = fields
  if (draft.agent === 'claude-code') return null
  const levels = Object.entries(LEVELS).map(([value, label]) => ({ value, label }))
  const unset = environment ? [{ value: '', label: 'Senza regole (come prima)' }] : []
  return (
    <>
      <Field name='network'>
        <Select
          label={LABELS['network']!}
          options={[...unset, ...levels]}
          value={draft.network}
          onChange={value => change({ network: value as Draft['network'] })}
          disabled={disabled}
        />
      </Field>
      {draft.network === 'allowlist' && (
        <Text
          name='domains'
          multiline
          {...fields}
          marked={marked === 'network' ? 'domains' : marked}
        />
      )}
    </>
  )
}

/** pi: how long an idle sandbox is kept. Anthropic manages its own sessions. */
function AutoStop({ draft, change, disabled, marked }: FieldsProps) {
  if (draft.agent !== 'pi') {
    const value = draft.agent === 'claude-code' ? 'a fine run' : 'automatico'
    return <TextField label='Auto-stop' value={value} onChange={() => {}} disabled />
  }
  return (
    <TextField
      label={LABELS['autoStopMinutes']!}
      value={draft.autoStopMinutes}
      onChange={autoStopMinutes => change({ autoStopMinutes })}
      disabled={disabled}
      invalid={marked === 'autoStopMinutes'}
      inputMode='numeric'
      hint='Da 0 a 240. Con 0 la sandbox si ferma a fine run.'
    />
  )
}

interface FormProps {
  environment: Environment | undefined
  list: List
  sending: boolean
  send: Send
  saved: (name: string) => void
}

function useForm({ environment, list, send, saved }: FormProps) {
  const [draft, setDraft] = useState(() => draftOf(environment, list.agents))
  const [refused, setRefused] = useState<{ text: string; field: string | undefined }>()

  const change = (part: Partial<Draft>) => {
    const next = { ...draft, ...part }
    if (part.agent && draft.agent === 'claude-code') next.network = 'none'
    setDraft('agent' in part || 'provider' in part ? fit(next, list.agents) : next)
  }
  const save = async () => {
    setRefused(undefined)
    const reply = await send('/api/environments', bodyOf(draft, environment?.id))
    if (!reply) return
    if (reply.status === 200) return saved(draft.name)
    const { error, field } = reply.body
    setRefused({ text: refusal(reply, draft), field: error === 'name_taken' ? 'name' : field })
  }

  return { draft, change, refused, save }
}

function Form(props: FormProps) {
  const { environment, list, sending } = props
  const { draft, change, refused, save } = useForm(props)
  const { editable } = list
  const fields = { draft, change, disabled: !editable || sending, marked: refused?.field }
  const verb = editable ? 'Modifica' : 'Vedi'
  return (
    <Card className='mt-6 flex flex-col items-start gap-4'>
      <h2 className='text-lg font-semibold'>
        {environment ? `${verb}: ${environment.name}` : 'Nuovo ambiente'}
      </h2>
      {!editable && <Badge>Sola lettura</Badge>}
      {environment?.invalid && (
        <p className='text-sm text-tag-muted'>{notAllowed(environment.invalid)}</p>
      )}
      <div className='grid w-full grid-cols-2 items-start gap-4'>
        <div className='flex flex-col gap-4'>
          <Text name='name' {...fields} />
          <Choices list={list} {...fields} />
          <AutoStop {...fields} />
        </div>
        <div className='flex flex-col gap-4'>
          <Network environment={environment} {...fields} />
          <Text name='setupScript' multiline {...fields} />
          <Text name='variables' multiline {...fields} />
          <p className='text-sm text-tag-muted'>Una variabile per riga, nella forma NOME=valore.</p>
        </div>
      </div>
      {refused && <Alert>{refused.text}</Alert>}
      {editable && (
        // aria-disabled, not disabled: a disabled button would drop the keyboard focus.
        <Button aria-disabled={sending} onClick={save}>
          Salva
        </Button>
      )}
    </Card>
  )
}

function autoStop({ agent, autoStopMinutes = DEFAULT_AUTO_STOP }: Environment): string {
  if (agent === 'managed-agents') return 'Spegnimento automatico'
  if (agent === 'claude-code' || autoStopMinutes === 0) return 'Spegnimento a fine run'
  return `Spegnimento dopo ${autoStopMinutes} ${autoStopMinutes === 1 ? 'minuto' : 'minuti'}`
}

interface ItemProps {
  environment: Environment
  editable: boolean
  sending: boolean
  open: () => void
  makeDefault: () => void
}

function Item({ environment, editable, sending, open, makeDefault }: ItemProps) {
  const { name, agent, provider, model, effort, orgDefault, invalid, network } = environment
  const verb = editable ? 'Modifica' : 'Vedi'
  return (
    <article aria-label={name}>
      <Card className='flex h-full flex-col items-start gap-3'>
        <div className='flex flex-wrap items-center gap-2'>
          <h2 className='text-lg font-semibold'>{name}</h2>
          {orgDefault && <Badge variant='primary'>Default org</Badge>}
          {invalid && <Badge>Non valido</Badge>}
        </div>
        <p className='text-sm'>
          {AGENTS[agent]} · {providerName(provider)} · {model}
          {effort && ` · effort ${effort}`}
        </p>
        {agent !== 'claude-code' && (
          <p className='text-sm'>
            Rete: {network ? LEVELS[network.level].toLowerCase() : 'senza regole'}
          </p>
        )}
        <p className='text-sm text-tag-muted'>{autoStop(environment)}</p>
        <div className='mt-auto flex flex-wrap gap-2'>
          <Button variant='ghost' aria-label={`${verb} ${name}`} onClick={open}>
            {verb}
          </Button>
          {editable && !orgDefault && !invalid && (
            <Button
              variant='ghost'
              aria-label={`Imposta ${name} come default`}
              aria-disabled={sending}
              onClick={makeDefault}>
              Imposta come default
            </Button>
          )}
        </div>
      </Card>
    </article>
  )
}

/** What the page says after a change, and which environment is in the form. */
function usePanel(send: Send) {
  const [notice, setNotice] = useState<Notice>()
  /** The environment in the form; none: a new one. */
  const [form, setForm] = useState<{ environment?: Environment }>()

  const open = (environment?: Environment) => {
    setNotice(undefined)
    setForm(environment ? { environment } : {})
  }
  const saved = (name: string) => {
    setForm(undefined)
    setNotice({ ok: true, text: `Ambiente ${name} salvato.` })
  }
  const makeDefault = async ({ id, name }: Environment) => {
    setNotice(undefined)
    const reply = await send('/api/environments/default', { id })
    if (!reply) return
    if (reply.status === 200) setNotice({ ok: true, text: `${name} è il default dell’org.` })
    else setNotice({ ok: false, text: REFUSALS[reply.body.error ?? ''] ?? FAILED })
  }

  return { notice, form, open, saved, makeDefault }
}

function Header({ editable = false, create }: { editable?: boolean; create: () => void }) {
  return (
    <div className='flex items-start justify-between gap-4'>
      <div>
        <h1 className='text-2xl font-bold'>Ambienti</h1>
        <p className='mt-1 text-tag-muted'>Coding agent, provider e impostazioni della sandbox</p>
        <p className='mt-1 text-sm text-tag-muted'>
          Ogni sandbox parte dall’ambiente del suo thread. Una modifica vale per le sandbox create
          dopo.
        </p>
      </div>
      {editable && <Button onClick={create}>Nuovo ambiente</Button>}
    </div>
  )
}

export function EnvironmentsPage(props: PageProps) {
  const { list, unavailable, sending, send } = useEnvironments(props)
  const { notice, form, open, saved, makeDefault } = usePanel(send)

  return (
    <>
      <Header editable={list?.editable} create={() => open()} />
      {unavailable && <Alert>Elenco degli ambienti non disponibile. Riprova tra poco.</Alert>}
      <Outcome notice={notice} />
      {list && (
        <div className='mt-6 grid grid-cols-2 gap-4'>
          {list.environments.map(e => (
            <Item
              key={e.id}
              environment={e}
              editable={list.editable}
              sending={sending}
              open={() => open(e)}
              makeDefault={() => makeDefault(e)}
            />
          ))}
        </div>
      )}
      {list && form && (
        <Form
          key={form.environment?.id ?? ''}
          environment={form.environment}
          list={list}
          sending={sending}
          send={send}
          saved={saved}
        />
      )}
    </>
  )
}
