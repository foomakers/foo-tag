import { Callout } from '@learnn/brand'
import type { ReactNode } from 'react'
import { Alert } from '../../page'
import type { PageProps } from '../useSettings'
import { ProviderStep } from './ProviderStep'
import { manifestScopes, type SetupState } from './setup'
import { SlackStep } from './SlackStep'
import { Steps } from './Steps'
import { Summary } from './Summary'
import { useSetup, type SetupFlow } from './useSetup'

const START = 'Collega la chat e il primo provider AI, senza modificare file.'
const COMPLETE = 'Tutto collegato. Da qui puoi sostituire i token in qualsiasi momento.'

function Layout({ subtitle, children }: { subtitle: string; children: ReactNode }) {
  return (
    <div className='max-w-3xl'>
      <h1 className='text-2xl font-bold'>Setup</h1>
      <p className='mt-1 text-tag-muted'>{subtitle}</p>
      {children}
    </div>
  )
}

function Denied() {
  return (
    <Layout subtitle='Collega la chat e il primo provider AI.'>
      <Alert title='Serve un admin org'>
        Solo un admin org può vedere e completare il setup. Chiedi a chi amministra FooTag nella tua
        azienda.
      </Alert>
      <p className='mt-6 text-sm'>
        <a className='underline underline-offset-2' href='/dashboard'>
          Vai alla dashboard
        </a>
      </p>
    </Layout>
  )
}

/** `unverified` are the permissions Slack did not confirm. */
function Connected({ botName, unverified }: { botName: string; unverified: string[] }) {
  return (
    <div role='status' className='mt-6'>
      <Callout title={`Slack collegato come @${botName}`}>
        Se Slack segnala la Request URL come non verificata, apri Event Subscriptions e premi Retry.
        {unverified.length > 0 &&
          ` Slack non ha confermato i permessi. Controlla che l’app li abbia tutti: ${unverified.join(', ')}.`}
      </Callout>
    </div>
  )
}

function CurrentStep({
  setup,
  page,
  flow,
}: {
  setup: SetupState
  page: PageProps
  flow: SetupFlow
}) {
  const { sending, tokens, connect, saveProvider, replace, cancel } = flow
  if (tokens === 'replacing')
    return <SlackStep setup={setup} sending={sending} connect={connect} cancel={cancel} />
  if (setup.next === 'slack') return <SlackStep setup={setup} sending={sending} connect={connect} />
  if (setup.next === 'provider')
    return <ProviderStep sending={sending} save={saveProvider} page={page} />
  return <Summary setup={setup} page={page} replace={replace} returned={tokens === 'closed'} />
}

export function SetupPage(props: PageProps) {
  const flow = useSetup(props)
  const { state, connected } = flow
  if (state === 'loading') return null
  if (state === 'forbidden') return <Denied />
  if (state === 'unavailable')
    return (
      <Layout subtitle={START}>
        <Alert>Setup non disponibile. Riprova tra poco.</Alert>
      </Layout>
    )
  const unverified = connected?.scopesVerified === false ? manifestScopes(state.manifestUrl) : []
  return (
    <Layout subtitle={state.next ? START : COMPLETE}>
      <Steps {...state} />
      {connected && state.slack && (
        <Connected botName={state.slack.botName} unverified={unverified} />
      )}
      <CurrentStep setup={state} page={props} flow={flow} />
    </Layout>
  )
}
