import { Button, Dialog, TextField } from '@learnn/brand'
import { useEffect, useRef, useState } from 'react'
import { Outcome, type Notice } from '../../page'
import { refusal, short, sourceOf, type Marketplace, type Preview, type Send } from './marketplace'

interface UpdateMarketplaceProps {
  marketplace: Marketplace
  send: Send
  sending: boolean
  close: () => void
  done: (text: string) => void
}

const skillChanges = ({ added, changed, dropped }: Preview['changed'][number]) =>
  [['nuove', added] as const, ['modificate', changed] as const, ['rimosse', dropped] as const]
    .filter(([, names]) => names.length)
    .map(([label, names]) => `${label}: ${names.join(', ')}`)
    .join(' · ')

function Changes({ preview }: { preview: Preview }) {
  const { from, commit, added, dropped, changed } = preview
  if (from === commit) return <p>Il marketplace è già a questo commit.</p>
  const lines = [
    ...dropped.map(({ plugin, on }) =>
      on ? `${plugin}: rimosso, verrà spento` : `${plugin}: rimosso`,
    ),
    ...added.map(plugin => `${plugin}: nuovo, spento`),
    ...changed.map(c => `${c.plugin}: skill ${skillChanges(c)}`),
  ]
  return (
    <>
      <p>
        Da {short(from)} a {short(commit)}
      </p>
      {lines.length ? (
        <ul className='flex list-disc flex-col gap-1 pl-5 text-sm'>
          {lines.map(line => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      ) : (
        <p className='text-sm text-tag-muted'>Nessuna skill cambia.</p>
      )}
    </>
  )
}

/** Compares first; the pin moves only on confirm, to the commit on screen. */
function useUpdate({ marketplace, send, sending, done }: UpdateMarketplaceProps) {
  const { repo } = marketplace
  const [commit, setCommit] = useState('')
  const [preview, setPreview] = useState<Preview>()
  const [refused, setRefused] = useState<Notice>()
  const edits = useRef(0)

  const compare = async () => {
    const asked = edits.current
    const wanted = commit.trim()
    setRefused(undefined)
    const target = { repo, ...(wanted && { commit: wanted }) }
    const { status, body } = await send('POST', '/api/marketplaces/preview', target)
    if (asked !== edits.current) return
    if (status === 200) setPreview(body as unknown as Preview)
    else setRefused(refusal(body, repo))
  }
  const edit = (value: string) => {
    edits.current++
    setCommit(value)
    setPreview(undefined)
  }
  const pin = async ({ from, commit: to }: Preview) => {
    if (sending) return
    setRefused(undefined)
    const { status, body } = await send('PUT', '/api/marketplaces/pin', { repo, from, commit: to })
    if (status !== 200) return setRefused(refusal(body, repo))
    done(`${repo} fissato a ${short(to)}. Vale per le prossime sandbox.`)
  }
  useEffect(() => void compare(), [])
  return { commit, edit, compare, preview, pin, refused }
}

export function UpdateMarketplace(props: UpdateMarketplaceProps) {
  const { marketplace, sending, close } = props
  const { commit, edit, compare, preview, pin, refused } = useUpdate(props)
  return (
    <Dialog title={`Aggiorna ${sourceOf(marketplace)}`} closeLabel='Annulla' onClose={close}>
      <div className='flex flex-col gap-4'>
        {preview ? (
          <Changes preview={preview} />
        ) : (
          <p className='text-sm text-tag-muted'>
            {sending ? 'Confronto in corso…' : 'Confronta un commit per vedere cosa cambia.'}
          </p>
        )}
        {preview && preview.from !== preview.commit && (
          <Button aria-disabled={sending} onClick={() => pin(preview)}>
            Fissa {short(preview.commit)}
          </Button>
        )}
        <form
          className='flex flex-col gap-4'
          onSubmit={e => {
            e.preventDefault()
            if (!sending) void compare()
          }}>
          <TextField
            label='Commit'
            hint='40 caratteri. Vuoto: l’ultimo del branch di default.'
            value={commit}
            onChange={edit}
          />
          <Button type='submit' variant='ghost' aria-disabled={sending}>
            Confronta
          </Button>
        </form>
      </div>
      <Outcome notice={refused} />
    </Dialog>
  )
}
