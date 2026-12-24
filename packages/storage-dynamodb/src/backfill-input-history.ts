import { configFromEnv, createDocClient, Table } from './client.js'
import { DynamoInputStore } from './collab-inputs.js'

const config = configFromEnv(process.env)
const inputs = new DynamoInputStore(new Table(createDocClient(config), config.table))
await inputs.backfillHistory()
