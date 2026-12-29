import { configFromEnv, createDocClient, Table } from './client.js'
import { rollbackInputClaims } from './rollback-input-claims.js'

const args = process.argv.slice(2)
if (
  args.length !== 2 ||
  !args.includes('--writers-drained') ||
  !args.some(a => a === '--dry-run' || a === '--apply')
) {
  throw new Error('Usage: rollback-input-claims-cli --writers-drained (--dry-run | --apply)')
}
const config = configFromEnv(process.env)
const result = await rollbackInputClaims(new Table(createDocClient(config), config.table), {
  writersDrained: true,
  apply: args.includes('--apply'),
})
console.log(JSON.stringify(result))
