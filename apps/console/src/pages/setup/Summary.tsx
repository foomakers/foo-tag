import { Badge, Button, Card } from '@learnn/brand'
import { useEffect, useRef, type ReactNode } from 'react'
import { masked } from '../keys'
import { providerName, type Provider } from '../providers/provider'
import { useSettings, type PageProps } from '../useSettings'
import type { SetupState } from './setup'

/** `action` changes the connection. */
function Connection(props: { name: string; text: string; action: ReactNode }) {
  return (
    <Card>
      <div className='flex items-center justify-between gap-4'>
        <div>
          <h2 className='text-lg font-semibold'>{props.name}</h2>
          <p className='mt-1 text-sm text-tag-muted'>{props.text}</p>
        </div>
        <div className='flex shrink-0 items-center gap-3'>
          <Badge variant='secondary'>✓ collegato</Badge>
          {props.action}
        </div>
      </div>
    </Card>
  )
}

function Chat({ slack, replace }: Pick<SetupState, 'slack'> & { replace: () => void }) {
  const source = slack?.source === 'console' ? 'salvati dalla console' : 'dell’ambiente'
  return (
    <Connection
      name={slack ? 'Slack' : 'Telegram'}
      text={slack ? `Bot @${slack.botName}. Token ${source}.` : 'Configurato nell’ambiente.'}
      action={
        <Button variant='ghost' onClick={replace}>
          {slack ? 'Sostituisci token' : 'Collega Slack'}
        </Button>
      }
    />
  )
}

function FirstProvider({ id, page }: { id: string; page: PageProps }) {
  const { state } = useSettings<{ providers: Provider[] }>('/api/providers', page)
  const key = typeof state === 'object' && state.providers.find(p => p.id === id)?.key
  return (
    <Connection
      name='Provider AI'
      text={`${providerName(id)}${key ? `, chiave ${masked(key)}` : ''}.`}
      action={
        <Button as='a' variant='ghost' className='inline-block' href='/provider-ai'>
          Gestisci provider
        </Button>
      }
    />
  )
}

interface SummaryProps {
  setup: SetupState
  page: PageProps
  replace: () => void
  /** The token form was just closed: focus goes back to the button that opened it. */
  returned: boolean
}

export function Summary({ setup, page, replace, returned }: SummaryProps) {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (returned) ref.current?.querySelector('button')?.focus()
  }, [])
  return (
    <div ref={ref} className='mt-6 flex flex-col gap-4'>
      <Chat slack={setup.slack} replace={replace} />
      {setup.provider && <FirstProvider id={setup.provider} page={page} />}
      <p className='text-sm text-tag-muted'>
        I token e le chiavi si sostituiscono, non si rileggono.
      </p>
      <div>
        <Button as='a' className='inline-block' href='/dashboard'>
          Vai alla dashboard
        </Button>
      </div>
    </div>
  )
}
