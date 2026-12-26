import { Badge, Button, Card, Table } from '@learnn/brand'
import { useState } from 'react'
import { send } from '../../channels/channel'
import { requestOf } from '../../page'
import { AgentsSection, useAgents } from '../agents/AgentsPage'
import { SettingsPage } from '../SettingsPage'
import { useSettings, type PageProps } from '../useSettings'
import { AddMarketplace } from './AddMarketplace'
import {
  short,
  sourceOf,
  summary,
  UNSUPPORTED,
  type Channel,
  type Marketplace,
  type Marketplaces,
  type Plugin,
  type Send,
} from './marketplace'
import { PluginScope } from './PluginScope'
import { UpdateMarketplace } from './UpdateMarketplace'

type Open =
  | { kind: 'add' }
  | { kind: 'update'; marketplace: Marketplace }
  | { kind: 'scope'; repo: string; plugin: Plugin }

function State({ scope, unsupported }: Plugin) {
  if (unsupported) return <Badge>non supportato</Badge>
  return scope === 'off' ? <Badge>○ spento</Badge> : <Badge variant='secondary'>● attivo</Badge>
}

interface PluginCardProps {
  plugin: Plugin
  /** Named when there is more than one marketplace. */
  source: string | undefined
  channels: Channel[]
  open: () => void
}

function PluginCard({ plugin, source, channels, open }: PluginCardProps) {
  const { name, scope, skills, errors, unsupported } = plugin
  const notes = [
    ...errors.map(e => `${e.skill}: ${e.reason}`),
    ...skills.flatMap(s =>
      s.refused ? [`Managed Agents ha rifiutato ${s.name}: ${s.refused}`] : [],
    ),
  ]
  const action = scope === 'off' ? 'Attiva' : 'Modifica'
  return (
    <article aria-label={name}>
      <Card className='flex h-full flex-col items-start gap-3'>
        <h2 className='text-lg font-semibold'>{name}</h2>
        <State {...plugin} />
        {source && <p className='text-sm text-tag-muted'>{source}</p>}
        <p>{unsupported ? UNSUPPORTED[unsupported] : summary(plugin, channels)}</p>
        {notes.length > 0 && (
          <div className='text-sm text-tag-muted'>
            <p>Skill con problemi</p>
            <ul className='list-disc break-words pl-5'>
              {notes.map(note => (
                <li key={note}>{note}</li>
              ))}
            </ul>
          </div>
        )}
        {!unsupported && (
          <Button variant='ghost' aria-label={`${action} ${name}`} onClick={open}>
            {action}
          </Button>
        )}
      </Card>
    </article>
  )
}

function MarketplaceTable({
  marketplaces,
  update,
}: {
  marketplaces: Marketplace[]
  update: (marketplace: Marketplace) => void
}) {
  return (
    <Card className='mt-6'>
      <h2 className='mb-3 text-lg font-semibold'>Marketplace</h2>
      {marketplaces.length ? (
        <Table
          label='Marketplace'
          head={['Sorgente', 'Versione fissata', <span className='sr-only'>Azioni</span>]}
          rows={marketplaces.map(m => [
            sourceOf(m),
            <span title={m.commit}>{short(m.commit)}</span>,
            <Button
              variant='ghost'
              aria-label={`Aggiorna ${sourceOf(m)}`}
              onClick={() => update(m)}>
              Aggiorna
            </Button>,
          ])}
        />
      ) : (
        <p className='text-tag-muted'>
          Nessun marketplace. Aggiungi un repository GitHub con pacchetti di skill.
        </p>
      )}
    </Card>
  )
}

function usePlugins(props: PageProps) {
  const { state, reload } = useSettings<Marketplaces>('/api/marketplaces', props)
  const [opened, setOpened] = useState<Open>()
  const [notice, setNotice] = useState<string>()
  const [sending, setSending] = useState(false)
  const request = requestOf(props)

  const open = (next: Open) => {
    setNotice(undefined)
    setOpened(next)
  }
  const ask: Send = async (method, url, body) => {
    setSending(true)
    const answer = await send(request, method, url, body)
    setSending(false)
    return answer
  }
  const done = async (text: string) => {
    setOpened(undefined)
    setNotice(text)
    await reload()
  }
  const dialog = { send: ask, sending, close: () => setOpened(undefined), done }
  return { state, notice, opened, open, dialog }
}

export function PluginsPage(props: PageProps) {
  const { state, notice, opened, open, dialog } = usePlugins(props)
  const agents = useAgents(props)
  const forbidden = state === 'forbidden' || agents.state === 'forbidden'
  return (
    <>
      <SettingsPage
        title='Plugins e Agents'
        subtitle='Pacchetti di skill per i canali e coding agent'
        state={forbidden ? 'forbidden' : state}
        notice={notice}
        action={() => <Button onClick={() => open({ kind: 'add' })}>+ Marketplace git</Button>}>
        {({ marketplaces, channels }) => (
          <>
            <MarketplaceTable
              marketplaces={marketplaces}
              update={marketplace => open({ kind: 'update', marketplace })}
            />
            <div className='mt-6 grid gap-4 sm:grid-cols-2 xl:grid-cols-3'>
              {marketplaces.flatMap(({ repo, plugins }) =>
                plugins.map(plugin => (
                  <PluginCard
                    key={`${repo} ${plugin.name}`}
                    {...{ plugin, channels }}
                    source={marketplaces.length > 1 ? sourceOf({ repo }) : undefined}
                    open={() => open({ kind: 'scope', repo, plugin })}
                  />
                )),
              )}
            </div>
            {opened?.kind === 'add' && <AddMarketplace {...dialog} />}
            {opened?.kind === 'update' && <UpdateMarketplace {...opened} {...dialog} />}
            {opened?.kind === 'scope' && (
              <PluginScope {...opened} {...dialog} channels={channels} />
            )}
          </>
        )}
      </SettingsPage>
      {!forbidden && <AgentsSection {...agents} />}
    </>
  )
}
