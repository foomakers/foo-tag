import { Badge, Table } from '@learnn/brand'
import type { ReactNode } from 'react'
import { time, when } from './format'
import type { Dashboard, Thread } from './model'
import { Blank, Section, TwoLines, unavailable } from './parts'

const SANDBOXES: Record<string, string> = {
  'docker-pi': 'pi · Docker',
  'managed-agents': 'Managed Agents',
}
const STATES = { running: 'In corso', queued: 'In coda', blocked: 'Bloccato' }

/** A Slack thread is named by the time of its first message, in seconds. */
const threadName = ({ platform, threadTs }: Thread) =>
  platform === 'Slack' ? `Thread del ${time.format(Number(threadTs) * 1000)}` : `Thread ${threadTs}`

const atEnd = (cell: ReactNode) => <span className='block text-right'>{cell}</span>

const threadRow = (thread: Thread) => [
  <TwoLines title={`${thread.channelId} · ${thread.platform}`} detail={threadName(thread)} />,
  thread.sandbox ? (SANDBOXES[thread.sandbox] ?? thread.sandbox) : 'Nessuna',
  thread.repo ?? '—',
  thread.lastActivityAt ? when(thread.lastActivityAt) : '—',
  atEnd(
    <Badge variant={thread.state === 'blocked' ? 'primary' : 'default'}>
      {STATES[thread.state]}
    </Badge>,
  ),
]

function Threads({ scope, threads }: Dashboard['work']) {
  if (!threads.available) return unavailable
  if (scope === 'unlinked')
    return (
      <Blank title='Account chat non collegato'>
        Scrivi <code className='font-mono font-semibold text-tag-text'>link</code> al bot per vedere
        i tuoi thread.
      </Blank>
    )
  if (!threads.value.length)
    return (
      <Blank title='Nessun lavoro in corso'>
        Qui vedrai i thread in corso, in coda o bloccati.
      </Blank>
    )
  return (
    <Table
      label='Lavoro nei thread'
      head={['Thread', 'Sandbox', 'Repository', 'Ultima attività', atEnd('Stato')]}
      rows={threads.value.map(threadRow)}
    />
  )
}

export function Work(work: Dashboard['work']) {
  const table = work.threads.available && work.threads.value.length > 0
  return (
    <Section title='Lavoro nei thread' named={!table}>
      <Threads {...work} />
    </Section>
  )
}
