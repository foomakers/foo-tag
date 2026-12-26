import { Button } from '@learnn/brand'

interface VerifyActionsProps {
  sending: boolean
  cancel?: () => void
}

export function VerifyActions({ sending, cancel }: VerifyActionsProps) {
  return (
    <div className='flex flex-wrap gap-2'>
      <Button type='submit' disabled={sending}>
        Verifica e salva
      </Button>
      {cancel && (
        <Button variant='ghost' disabled={sending} onClick={cancel}>
          Annulla
        </Button>
      )}
    </div>
  )
}
