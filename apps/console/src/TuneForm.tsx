import { useState, type ReactNode } from 'react'
import { Badge, Button, Callout, Card, Checkbox, Select } from '@learnn/brand'
import { Refusal } from './page'
import {
  overridesOf,
  withShownConnectors,
  type Allowed,
  type Level,
  type Repository,
  type SaveOutcome,
  type TuneValues,
  type TuneView,
} from './tune-values'

const LEVELS: Record<Level, string> = { thread: 'Thread', channel: 'Canale', org: 'Org' }
const NOT_SENT =
  'Il modello scelto non prevede l’effort: il valore resta salvato ma non viene inviato.'

function Field({ name, level, children }: { name: string; level: Level; children: ReactNode }) {
  return (
    <fieldset>
      <legend className='mb-2 text-sm font-medium'>{name}</legend>
      <div className='flex flex-wrap items-center gap-3'>
        {children}
        <Badge variant={level === 'thread' ? 'primary' : 'default'}>{LEVELS[level]}</Badge>
      </div>
    </fieldset>
  )
}

interface ChoiceProps {
  name: string
  value: string | null
  /** What applies without a choice. */
  fallback: { value?: string; level: Level }
  allowed: string[]
  hint?: string | false
  onChange: (value: string | null) => void
}

function Choice({ name, value, fallback, allowed, hint, onChange }: ChoiceProps) {
  const refused = value !== null && !allowed.includes(value)
  const isStale = (id?: string) => id !== undefined && !allowed.includes(id)
  const options = [
    {
      value: '',
      label: `Default (${fallback.value ?? 'del provider'}${isStale(fallback.value) ? ', non più consentito' : ''})`,
    },
    ...allowed.map(id => ({ value: id, label: id })),
    ...(refused ? [{ value, label: `${value} (non più consentito)` }] : []),
  ]
  return (
    <Field name={name} level={value === null ? fallback.level : 'thread'}>
      <Select
        label={name}
        options={options}
        value={value ?? ''}
        invalid={isStale(value ?? fallback.value)}
        onChange={v => onChange(v || null)}
      />
      {hint && <p className='order-last basis-full text-sm text-tag-muted'>{hint}</p>}
    </Field>
  )
}

interface ConnectorsProps {
  value: string[] | null
  fallback: { value: string[]; level: Level }
  allowed: string[]
  onChange: (value: string[] | null) => void
}

function Connectors({ value, fallback, allowed, onChange }: ConnectorsProps) {
  const selected = value ?? fallback.value
  const toggle = (id: string, on: boolean) =>
    onChange(allowed.filter(a => (a === id ? on : selected.includes(a))))
  if (!allowed.length)
    return (
      <Field name='Connectors' level={fallback.level}>
        <p className='text-sm text-tag-muted'>Nessun Connector abilitato in questo canale.</p>
      </Field>
    )
  return (
    <Field name='Connectors' level={value ? 'thread' : fallback.level}>
      <Checkbox
        label='Usa il default'
        checked={value === null}
        onChange={on => onChange(on ? null : fallback.value)}
      />
      {allowed.map(id => (
        <Checkbox
          key={id}
          label={id}
          checked={selected.includes(id)}
          disabled={value === null}
          onChange={on => toggle(id, on)}
        />
      ))}
    </Field>
  )
}

/** Not a repository name, so never one of the options' values. */
const DEFAULT = '*'

interface RepositoryFieldProps {
  repository: Repository
  onChange: (value: string | null) => void
}

function RepositoryField({ repository, onChange }: RepositoryFieldProps) {
  const { value, defaultRepo = 'nessuno', allowed, locked } = repository
  // A locked one may have left the channel's list since.
  const repos = value && !allowed.includes(value) ? [...allowed, value] : allowed
  return (
    <Field name='Repo' level={value === null ? 'channel' : 'thread'}>
      <Select
        label='Repo'
        options={[
          { value: DEFAULT, label: `Default (${defaultRepo})` },
          { value: '', label: 'nessuno' },
          ...repos.map(repo => ({ value: repo, label: repo })),
        ]}
        value={value ?? DEFAULT}
        onChange={next => onChange(next === DEFAULT ? null : next)}
        disabled={locked}
      />
      {locked && <Badge>Bloccato</Badge>}
      {locked && (
        <p className='order-last basis-full text-sm text-tag-muted'>
          La sandbox è già stata creata: per un altro repository apri un nuovo thread.
        </p>
      )}
    </Field>
  )
}

function Outcome({ outcome }: { outcome: SaveOutcome }) {
  if (outcome === 'sent')
    return (
      <div role='status'>
        <Callout type='info' title='Salvataggio inviato'>
          Ogni modifica sarà annotata dal bot nel thread e vale dalla risposta successiva.
        </Callout>
      </div>
    )
  if (outcome === 'failed')
    return (
      <div role='alert'>
        <Callout type='warning' title='Salvataggio non riuscito'>
          Riprova, o scrivi <code>tune</code> nella chat per un nuovo link.
        </Callout>
      </div>
    )
  if ('notice' in outcome)
    return (
      <div role='alert'>
        <Callout type='warning' title='Repository rifiutato'>
          <Refusal {...outcome.notice} />
        </Callout>
      </div>
    )
  const { models, efforts, connectors, repos } = outcome.allowed
  return (
    <div role='alert'>
      <Callout type='warning' title='Un valore non è più consentito: niente è cambiato'>
        Modelli: {models.join(', ')}. Effort: {efforts.join(', ')}. Connectors:{' '}
        {connectors.join(', ') || 'nessuno'}.{repos && ` Repo: ${repos.join(', ') || 'nessuno'}.`}
      </Callout>
    </div>
  )
}

interface TuneFormProps {
  view: TuneView
  save: (values: TuneValues) => Promise<SaveOutcome>
}

function useTuneForm({ view, save }: TuneFormProps) {
  const { settings, repository } = view
  const [values, setValues] = useState<TuneValues>(() => ({
    ...overridesOf(settings),
    ...(repository && { repo: repository.value }),
  }))
  const [allowed, setAllowed] = useState<Allowed>(view.allowed)
  const [outcome, setOutcome] = useState<SaveOutcome>()
  const [sending, setSending] = useState(false)

  const edit = (change: Partial<TuneValues>) => {
    setValues({ ...values, ...change })
    setOutcome(undefined)
  }
  const submit = async () => {
    setSending(true)
    const result = await save(withShownConnectors(values, allowed))
    if (typeof result === 'object' && 'allowed' in result) setAllowed(result.allowed)
    setOutcome(result)
    setSending(false)
  }
  return { values, allowed, outcome, sending, edit, submit }
}

export function TuneForm(props: TuneFormProps) {
  const { defaults, repository } = props.view
  const { values, allowed, outcome, sending, edit, submit } = useTuneForm(props)

  return (
    <Card className='mt-6 flex max-w-xl flex-col gap-6'>
      <Choice
        name='Modello'
        value={values.model}
        fallback={defaults.model}
        allowed={allowed.models}
        onChange={model => edit({ model })}
      />
      <Choice
        name='Effort'
        value={values.effort}
        fallback={defaults.effort}
        allowed={allowed.efforts}
        hint={allowed.withoutEffort.includes(values.model ?? defaults.model.value) && NOT_SENT}
        onChange={effort => edit({ effort })}
      />
      {repository && (
        <RepositoryField
          repository={{ ...repository, value: values.repo ?? null }}
          onChange={repo => edit({ repo })}
        />
      )}
      <Connectors
        value={values.connectors}
        fallback={defaults.connectors}
        allowed={allowed.connectors}
        onChange={connectors => edit({ connectors })}
      />
      {outcome && <Outcome outcome={outcome} />}
      <div>
        <Button disabled={sending} onClick={submit}>
          Salva
        </Button>
      </div>
    </Card>
  )
}
