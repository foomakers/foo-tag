import { Badge, Button, Callout, Card, Select, Table } from '@learnn/brand'
import { useEffect, useState } from 'react'

interface UserRow {
  id: string
  email: string
  name: string
  platforms: string[]
  orgAdmin: boolean
  adminOf: string[]
}

interface List {
  users: UserRow[]
  channels: string[]
}

type State = 'loading' | 'forbidden' | 'unavailable' | List
type Notice = { ok: boolean; text: string }

interface UsersPageProps {
  path: string
  fetch: typeof fetch
  navigate: (url: string) => void
}

/** Option value of the org admin role; any other value is a channel id. */
const ORG_ADMIN = 'org-admin'

const APPLIED = 'Ruolo aggiornato. Vale dalla prossima richiesta di questo utente.'
const FAILED = 'Modifica non riuscita. Riprova tra poco.'
const REFUSALS: Record<string, string> = {
  last_org_admin: 'Deve restare almeno un admin org.',
  link_required:
    'Serve un account chat collegato sul client di quel canale. L’utente lo può collegare scrivendo link nella chat.',
}

const roleLabel = (role: string) => (role === ORG_ADMIN ? 'Admin org' : `Admin di ${role}`)

type Request = (url: string, init?: RequestInit) => Promise<{ status: number; body: unknown }>

async function send(request: Request, change: object): Promise<Notice> {
  try {
    const { status, body } = await request('/api/roles', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(change),
    })
    return status === 200
      ? { ok: true, text: APPLIED }
      : { ok: false, text: REFUSALS[(body as { error?: string }).error ?? ''] ?? FAILED }
  } catch {
    return { ok: false, text: FAILED }
  }
}

function useUsers({ path, fetch, navigate }: UsersPageProps) {
  const [state, setState] = useState<State>('loading')
  const [notice, setNotice] = useState<Notice>()
  const [sending, setSending] = useState(false)

  const request: Request = async (url, init) => {
    const res = await fetch(url, init)
    if (res.status === 401) navigate(`/sign-in?return=${encodeURIComponent(path)}`)
    return { status: res.status, body: await res.json().catch(() => ({})) }
  }

  const load = async () => {
    try {
      const { status, body } = await request('/api/users')
      if (status === 200) setState(body as List)
      else if (status !== 401) setState(status === 403 ? 'forbidden' : 'unavailable')
    } catch {
      setState('unavailable')
    }
  }

  useEffect(() => void load(), [])

  /** The list is read again whatever the outcome: it shows what the server has. */
  const change = async (user: UserRow, role: string, action: 'add' | 'remove') => {
    setSending(true)
    setNotice(undefined)
    const target = role === ORG_ADMIN ? { role } : { role: 'channel-admin', channelId: role }
    const outcome = await send(request, { userId: user.id, ...target, action })
    await load()
    setNotice(outcome)
    setSending(false)
  }

  return { state, notice, sending, change }
}

interface RoleControlProps {
  user: UserRow
  channels: string[]
  sending: boolean
  change: (user: UserRow, role: string, action: 'add' | 'remove') => void
}

function RoleControl({ user, channels, sending, change }: RoleControlProps) {
  const [role, setRole] = useState(ORG_ADMIN)
  const held = role === ORG_ADMIN ? user.orgAdmin : user.adminOf.includes(role)
  const verb = held ? 'Rimuovi' : 'Assegna'
  return (
    <div className='flex items-center gap-2'>
      <Select
        label={`Ruolo da cambiare: ${user.name}`}
        options={[ORG_ADMIN, ...channels].map(value => ({ value, label: roleLabel(value) }))}
        value={role}
        onChange={setRole}
      />
      <Button
        variant='ghost'
        disabled={sending}
        aria-label={`${verb} ${roleLabel(role)}: ${user.name}`}
        onClick={() => change(user, role, held ? 'remove' : 'add')}>
        {verb}
      </Button>
    </div>
  )
}

function RoleBadge({ user }: { user: UserRow }) {
  if (user.orgAdmin) return <Badge variant='primary'>Admin org</Badge>
  return <Badge>{user.adminOf.length ? roleLabel(user.adminOf.join(', ')) : 'Membro'}</Badge>
}

function Can({ note = '' }: { note?: string }) {
  return (
    <>
      <span aria-hidden='true'>✓</span>
      <span className='sr-only'>Sì</span>
      {note}
    </>
  )
}

const cannot = (
  <>
    <span aria-hidden='true'>—</span>
    <span className='sr-only'>No</span>
  </>
)

const PERMISSIONS = [
  ['Tune del thread', <Can />, <Can />, <Can />],
  ['Default del canale', cannot, <Can note=' (propri)' />, <Can />],
  ['Default dell’org', cannot, cannot, <Can />],
  ['Provider, chiavi, ruoli', cannot, cannot, <Can />],
]

function Alert({ children }: { children: string }) {
  return (
    <div role='alert' className='mt-6'>
      <Callout type='warning'>{children}</Callout>
    </div>
  )
}

export function UsersPage(props: UsersPageProps) {
  const { state, notice, ...control } = useUsers(props)
  return (
    <>
      <h1 className='text-2xl font-bold'>Utenti e ruoli</h1>
      <p className='mt-1 text-tag-muted'>Accesso Google limitato al dominio aziendale</p>
      {state === 'forbidden' && <Alert>Solo un admin org può vedere e cambiare i ruoli.</Alert>}
      {state === 'unavailable' && <Alert>Elenco non disponibile. Riprova tra poco.</Alert>}
      {typeof state === 'object' && (
        <>
          {notice && !notice.ok && <Alert>{notice.text}</Alert>}
          {notice?.ok && (
            <div role='status' className='mt-6'>
              <Callout type='info'>{notice.text}</Callout>
            </div>
          )}
          <Card className='mt-6 flex flex-col gap-4'>
            <h2 className='text-lg font-semibold'>Utenti</h2>
            <Table
              label='Utenti'
              head={['Utente', 'Account chat', 'Ruolo', 'Cambia ruolo']}
              rows={state.users.map(user => [
                <>
                  <span className='block font-medium'>{user.name}</span>
                  <span className='text-tag-muted'>{user.email}</span>
                </>,
                user.platforms.join(', ') || 'non collegato',
                <RoleBadge user={user} />,
                <RoleControl key={user.id} user={user} channels={state.channels} {...control} />,
              ])}
            />
          </Card>
          <Card className='mt-6 flex flex-col gap-4'>
            <h2 className='text-lg font-semibold'>Cosa può fare ogni ruolo</h2>
            <Table
              label='Cosa può fare ogni ruolo'
              head={['Permesso', 'Membro', 'Admin canale', 'Admin org']}
              rows={PERMISSIONS}
            />
          </Card>
        </>
      )}
    </>
  )
}
