import { useState } from 'react'
import { useSettings, type PageProps } from '../useSettings'
import type { SetupState } from './setup'
import type { Tokens } from './TokenForm'

export function useSetup(props: PageProps) {
  const { state, sending, save } = useSettings<SetupState>('/api/setup', props)
  const [tokens, setTokens] = useState<'untouched' | 'replacing' | 'closed'>('untouched')
  const [connected, setConnected] = useState<{ scopesVerified?: boolean }>()

  const connect = async (change: Tokens) => {
    const result = await save(change, '/api/setup/slack')
    if (result.ok) {
      setConnected(result)
      setTokens(t => (t === 'replacing' ? 'closed' : t))
    }
    return result
  }
  const saveProvider = (change: object) => {
    setConnected(undefined)
    return save(change, '/api/providers')
  }
  const replace = () => {
    setConnected(undefined)
    setTokens('replacing')
  }
  const cancel = () => setTokens('closed')
  return { state, sending, tokens, connected, connect, saveProvider, replace, cancel }
}

export type SetupFlow = ReturnType<typeof useSetup>
