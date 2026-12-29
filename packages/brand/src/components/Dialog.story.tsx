import { useState } from 'react'
import { Button } from './Button'
import { Dialog } from './Dialog'
import { TextField } from './TextField'

export function OpenDialog() {
  const [open, setOpen] = useState(false)
  return (
    <>
      <Button onClick={() => setOpen(true)}>Open</Button>
      {open && (
        <Dialog title='Edit' closeLabel='Close' error='Refused' onClose={() => setOpen(false)}>
          <TextField label='Name' value='' onChange={() => {}} />
        </Dialog>
      )}
    </>
  )
}
