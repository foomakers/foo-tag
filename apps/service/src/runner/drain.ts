import { Table, createDocClient, configFromEnv } from '@learnn/storage-dynamodb'

/** Set by the runner just before it powers off; cleared on boot. EC2 says `running` until halt. */
export interface DrainMarker {
  isSet(): Promise<boolean>
  set(): Promise<void>
  clear(): Promise<void>
}

export class InMemoryDrainMarker implements DrainMarker {
  private on = false
  async isSet(): Promise<boolean> {
    return this.on
  }
  async set(): Promise<void> {
    this.on = true
  }
  async clear(): Promise<void> {
    this.on = false
  }
}

const PK = 'RUNNER_DRAIN'
const SK = 'marker'

export function dynamoDrainMarker(table: Table): DrainMarker {
  return {
    isSet: async () => (await table.query(PK)).length > 0,
    set: async () => {
      await table.put({ pk: PK, sk: SK })
    },
    clear: async () => {
      await table.delete(PK, SK)
    },
  }
}

export function dynamoDrainMarkerFromEnv(env: Record<string, string | undefined>): DrainMarker {
  const config = configFromEnv(env)
  return dynamoDrainMarker(new Table(createDocClient(config), config.table))
}
