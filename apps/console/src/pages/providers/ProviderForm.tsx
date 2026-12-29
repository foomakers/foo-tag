import { Dialog } from '@learnn/brand'
import { SettingsForm } from '../SettingsForm'
import { ProviderFields, useProviderDraft, type ProviderDraftProps } from './ProviderFields'

interface ProviderFormProps extends ProviderDraftProps {
  title: string
  sending: boolean
  close: () => void
}

export function ProviderForm({ choices, title, sending, save, close }: ProviderFormProps) {
  const draft = useProviderDraft({ choices, save })
  return (
    <Dialog title={title} closeLabel='Chiudi' error={draft.error.other} onClose={close}>
      <SettingsForm sending={sending} submit={draft.submit}>
        <ProviderFields draft={draft} />
      </SettingsForm>
    </Dialog>
  )
}
