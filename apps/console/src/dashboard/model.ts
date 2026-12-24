export type Read<T> = { available: true; value: T } | { available: false }

export interface Thread {
  channelId: string
  threadTs: string
  platform: string
  repo?: string
  sandbox?: string
  state: 'running' | 'queued' | 'blocked'
  lastActivityAt?: string
}

export interface Costs {
  /** `YYYY-MM` */
  month: string
  providers: { provider: string; usedUsd: number; capUsd?: number }[]
}

export type AlertItem =
  | { kind: 'cap'; provider: string; reached: true }
  | { kind: 'cap'; provider: string; reached: false; spentUsd: number; capUsd: number }
  | { kind: 'connector'; connector: string; reason?: 'revoked' | 'transient-timeout' }
  | { kind: 'blocked'; limit: 'run' | 'job' | 'day' | 'model'; channelId?: string }
  | {
      kind: 'operation'
      type: string
      state: 'failed' | 'uncertain'
      at: string
      channelId?: string
    }

export interface Dashboard {
  status: { state: 'operational' | 'degraded'; clients: string[]; down: string[] }
  work: { scope: 'all' | 'own' | 'unlinked'; threads: Read<Thread[]> }
  costs: Read<Costs>
  alerts: Read<AlertItem[]>
}
