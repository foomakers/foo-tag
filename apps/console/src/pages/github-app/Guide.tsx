import { Button, Card } from '@learnn/brand'
import { useId } from 'react'

const PERMISSIONS = [
  ['Contents', 'Lettura'],
  ['Metadata', 'Lettura'],
  ['Issues', 'Lettura e scrittura'],
]

export function Guide({ installUrl }: { installUrl: string | undefined }) {
  const id = useId()
  return (
    <section aria-labelledby={id}>
      <Card className='flex flex-col items-start gap-4'>
        <h2 id={id} className='text-lg font-semibold'>
          Installazione su GitHub
        </h2>
        <p className='text-sm text-tag-muted'>
          L’owner dell’organizzazione GitHub può installare l’App. Un admin del repository può farlo
          se le regole lo consentono. Altrimenti, chiedi l’approvazione all’owner.
        </p>
        <ol className='flex list-decimal flex-col gap-3 self-stretch pl-5 text-sm'>
          <li>Seleziona l’organizzazione e solo i repository da collegare.</li>
          <li>
            Controlla i permessi e conferma su GitHub.
            <dl className='mt-2 rounded-lg border border-tag-border px-3 py-2'>
              {PERMISSIONS.map(([name, grant]) => (
                <div key={name} className='flex justify-between gap-4 py-1'>
                  <dt>{name}</dt>
                  <dd className='text-right font-semibold'>{grant}</dd>
                </div>
              ))}
            </dl>
          </li>
          <li>
            Torna qui e seleziona <strong>Riprova</strong> per verificare l’accesso.
          </li>
        </ol>
        {installUrl && (
          <Button as='a' href={installUrl} target='_blank' rel='noreferrer'>
            Installa su GitHub <span aria-hidden>↗</span>
          </Button>
        )}
      </Card>
    </section>
  )
}
