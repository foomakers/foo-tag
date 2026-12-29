import { Button, Card, TextField } from '@learnn/brand'
import { useId, useRef, useState, type ReactNode } from 'react'
import type { Notice, Request } from '../page'
import { channelName, FAILED, personName, send, type ChannelAccess, type Person } from './channel'

export interface AccessChange {
  userId: string
  action: 'add' | 'remove'
}

export async function sendAccess(
  request: Request,
  channel: ChannelAccess,
  { userId, action }: AccessChange,
): Promise<Notice> {
  const { channelId, platform } = channel
  const change = { channelId, userId, action }
  const { status, body } = await send(request, 'PUT', '/api/channels/access', change)
  const label = channelName(channel)
  const done = action === 'add' ? `aggiunto a ${label}` : `rimosso da ${label}`
  if (status === 200)
    return { ok: true, text: `${userId} ${done}. Vale dal prossimo messaggio in chat.` }
  const refusals: Record<string, string> = {
    invalid_user: `ID utente non valido per ${platform}: ${platform === 'Slack' ? 'ad esempio U0123456789' : 'usa solo cifre'}.`,
    channel_admin_required: `Solo un admin di ${label} o un admin org può cambiare gli accessi.`,
    unknown: `Il canale ${label} non esiste più.`,
  }
  return { ok: false, text: refusals[String(body['error'])] ?? FAILED }
}

interface PeopleProps {
  label: string
  people: Person[]
  empty: string
  action?: (person: Person) => ReactNode
}

function People({ label, people, empty, action }: PeopleProps) {
  if (people.length === 0) return <p className='text-sm text-tag-muted'>{empty}</p>
  return (
    <ul aria-label={label} className='flex w-full flex-col gap-2'>
      {people.map(person => (
        <li key={person.id} className='flex items-center justify-between gap-4 text-sm'>
          <span>{personName(person)}</span>
          {action?.(person)}
        </li>
      ))}
    </ul>
  )
}

interface AccessProps {
  channel: ChannelAccess
  /** An org admin gives the channel admin role on its own page. */
  managesRoles: boolean
  sending: boolean
  /** True when the server applied the change. */
  change: (change: AccessChange) => Promise<boolean>
}

function AddUser({ channel, sending, change }: Omit<AccessProps, 'managesRoles'>) {
  const [userId, setUserId] = useState('')
  const add = async () => {
    if (await change({ userId: userId.trim(), action: 'add' })) setUserId('')
  }
  return (
    <form
      className='flex w-full flex-col items-start gap-3'
      onSubmit={e => {
        e.preventDefault()
        void add()
      }}>
      <TextField
        label={`ID utente ${channel.platform}`}
        required
        value={userId}
        onChange={setUserId}
      />
      <Button type='submit' variant='ghost' aria-disabled={sending}>
        Aggiungi alla lista
      </Button>
    </form>
  )
}

function Admins({ admins, managesRoles }: { admins: Person[]; managesRoles: boolean }) {
  return (
    <>
      <h3 className='font-semibold'>Amministratori</h3>
      <People label='Amministratori' people={admins} empty='Nessuno.' />
      {managesRoles && (
        <Button as='a' variant='ghost' href='/utenti'>
          Gestisci i ruoli
        </Button>
      )}
    </>
  )
}

/** Who may use the bot in the channel. Admins are shown only: their role is changed elsewhere. */
export function Access({ channel, managesRoles, sending, change }: AccessProps) {
  const id = useId()
  const allowed = useRef<HTMLHeadingElement>(null)
  const { admins, allowlist, editable } = channel

  /** The pressed button leaves with its row: the focus stays in the section. */
  const remove = async (userId: string) => {
    if (await change({ userId, action: 'remove' })) allowed.current?.focus()
  }

  return (
    <section aria-labelledby={id} className='mt-6'>
      <Card className='flex flex-col items-start gap-4'>
        <h2 id={id} className='text-lg font-semibold'>
          Accessi
        </h2>
        <Admins admins={admins} managesRoles={managesRoles} />
        <h3 ref={allowed} tabIndex={-1} className='font-semibold outline-none'>
          Utenti ammessi
        </h3>
        <People
          label='Utenti ammessi'
          people={allowlist}
          empty='Lista vuota. Il bot risponde solo agli amministratori del canale.'
          action={
            editable
              ? person => (
                  <Button
                    variant='ghost'
                    aria-label={`Rimuovi ${personName(person)}`}
                    aria-disabled={sending}
                    onClick={() => remove(person.id)}>
                    Rimuovi
                  </Button>
                )
              : undefined
          }
        />
        {editable && <AddUser {...{ channel, sending, change }} />}
        <p className='text-sm text-tag-muted'>
          Gli amministratori mantengono l’accesso anche fuori dalla lista.
        </p>
      </Card>
    </section>
  )
}
