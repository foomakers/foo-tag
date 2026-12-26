import { Badge } from '@learnn/brand'
import type { SetupState } from './setup'

export function Steps({ slack, telegram, provider, next }: SetupState) {
  const steps = [
    { id: 'slack', name: telegram && !slack ? 'Telegram' : 'Slack', done: slack || telegram },
    { id: 'provider', name: 'Provider AI', done: provider },
  ]
  return (
    <ol aria-label='Passi del setup' className='mt-6 flex gap-3'>
      {steps.map(({ id, name, done }, i) => (
        <li key={id} aria-current={id === next ? 'step' : undefined}>
          {id === next ? (
            <Badge variant='primary'>{`${i + 1}. ${name}`}</Badge>
          ) : done ? (
            <Badge variant='secondary'>{`✓ ${name}: completato`}</Badge>
          ) : (
            <Badge>{`${i + 1}. ${name}: da fare`}</Badge>
          )}
        </li>
      ))}
    </ol>
  )
}
