import { Button, Dialog, TextField } from '@learnn/brand'
import { useState } from 'react'
import { Outcome, type Notice } from '../../page'
import { refusal, short, type Send } from './marketplace'

interface AddMarketplaceProps {
  send: Send
  sending: boolean
  close: () => void
  done: (text: string) => void
}

export function AddMarketplace({ send, sending, close, done }: AddMarketplaceProps) {
  const [repo, setRepo] = useState('')
  const [refused, setRefused] = useState<Notice>()

  const add = async () => {
    if (sending) return
    setRefused(undefined)
    const { status, body } = await send('POST', '/api/marketplaces', { repo })
    if (status !== 200) return setRefused(refusal(body, repo.trim()))
    const pin = short(String(body['commit']))
    done(`${String(body['repo'])} aggiunto e fissato a ${pin}. I suoi plugin sono spenti.`)
  }
  return (
    <Dialog title='Aggiungi marketplace' closeLabel='Annulla' onClose={close}>
      <form
        className='flex flex-col gap-4'
        onSubmit={e => {
          e.preventDefault()
          void add()
        }}>
        <TextField
          label='Repository GitHub'
          hint='owner/nome. Deve essere leggibile dalla GitHub App e avere .claude-plugin/marketplace.json.'
          required
          value={repo}
          onChange={setRepo}
        />
        <Button type='submit' aria-disabled={sending}>
          Aggiungi
        </Button>
      </form>
      <Outcome notice={refused} />
    </Dialog>
  )
}
