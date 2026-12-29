import { Badge, Card, Select } from '@learnn/brand'
import type { Repository, SandboxLock } from './tune-values'

const DOCKER_NOTE =
  'restano fissi repository e ambiente. Per cambiarli apri un nuovo thread. Le modifiche a modello ed effort valgono dalla prossima esecuzione.'
const NOTES: Record<SandboxLock['agent'], string> = {
  'managed-agents':
    'Su Managed Agents repository, ambiente, modello ed effort restano fissi: per cambiarli apri un nuovo thread.',
  pi: `Su pi ${DOCKER_NOTE}`,
  'claude-code': `Su Claude Code ${DOCKER_NOTE}`,
}
const PROVIDER_DEFAULT = 'default del provider'

/** The fixed values, as the panel and a refused save name them. */
export const fixedValues = ({ environment, model, effort }: SandboxLock): [string, string][] => [
  ['Ambiente', environment],
  ...(model === undefined
    ? []
    : ([
        ['Modello', model],
        ['Effort', effort ?? PROVIDER_DEFAULT],
      ] satisfies [string, string][])),
]

function Fixed({ name, text }: { name: string; text: string }) {
  return (
    <fieldset>
      <legend className='mb-2 text-sm font-medium'>{name}</legend>
      <Select
        label={name}
        options={[{ value: '', label: text }]}
        value=''
        onChange={() => {}}
        disabled
      />
    </fieldset>
  )
}

interface LockedPanelProps {
  locked: SandboxLock
  repository?: Repository
}

/** What the thread's sandbox fixed, for the life of the thread. */
export function LockedPanel({ locked, repository }: LockedPanelProps) {
  return (
    <Card className='mt-6 max-w-xl'>
      <section aria-labelledby='tune-locked' className='flex flex-col gap-6'>
        <h2 id='tune-locked' className='flex flex-wrap items-center gap-3 font-semibold'>
          Sandbox creata <Badge>Bloccato</Badge>
        </h2>
        {repository?.locked && <Fixed name='Repo' text={repository.value || 'nessuno'} />}
        {fixedValues(locked).map(([name, text]) => (
          <Fixed key={name} name={name} text={text} />
        ))}
        <p className='text-sm text-tag-muted'>{NOTES[locked.agent]}</p>
      </section>
    </Card>
  )
}
