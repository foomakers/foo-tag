import { Badge, Button, Card } from '@learnn/brand'
import { useId } from 'react'
import { countText, type GitHubApp, type Repository } from './github-app'

const BLOCKED = {
  'not-installed': 'Aggiungi il repository all’installazione su GitHub.',
  suspended: 'L’installazione è sospesa: riattivala su GitHub.',
  'permission-not-granted': 'Mancano permessi: controlla Contents e Issues su GitHub.',
}

function result(repository: Repository) {
  if (repository.status === 'verified')
    return {
      label: 'Verificato',
      variant: 'secondary',
      detail: 'Tutti i permessi richiesti sono presenti.',
    } as const
  if (repository.status === 'blocked')
    return { label: 'Bloccato', variant: 'primary', detail: BLOCKED[repository.cause] } as const
  return {
    label: 'Sconosciuto',
    variant: 'default',
    detail: 'Verifica non disponibile. Riprova tra poco.',
  } as const
}

function Row({ repository }: { repository: Repository }) {
  const { label, variant, detail } = result(repository)
  return (
    <li className='py-4'>
      <div className='flex flex-wrap items-center justify-between gap-2'>
        <code className='break-all font-mono text-sm'>{repository.repo}</code>
        <Badge variant={variant}>{label}</Badge>
      </div>
      <p className='mt-1 text-sm text-tag-muted'>{detail}</p>
    </li>
  )
}

interface AccessProps {
  app: GitHubApp
  sending: boolean
  recheck: () => void
}

export function Access({ app, sending, recheck }: AccessProps) {
  const id = useId()
  return (
    <section aria-labelledby={id}>
      <Card className='flex flex-col gap-4'>
        <div className='flex flex-wrap items-center justify-between gap-4'>
          <div>
            <h2 id={id} className='text-lg font-semibold'>
              Repository collegati
            </h2>
            <p className='text-sm text-tag-muted'>{countText(app)}</p>
          </div>
          <Button variant='ghost' disabled={sending} onClick={recheck}>
            Riprova
          </Button>
        </div>
        <ul className='divide-y divide-tag-border border-y border-tag-border'>
          {app.repositories.map(r => (
            <Row key={r.repo} repository={r} />
          ))}
        </ul>
        <p className='text-sm text-tag-muted'>
          Se le credenziali attive sono illeggibili, i nuovi accessi si bloccano. La fonte non
          cambia.
        </p>
      </Card>
    </section>
  )
}
