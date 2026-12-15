// pnpm --filter @learnn/service run start|stop|status (repo root = three levels above dist/).
import { fileURLToPath } from 'node:url'
import { realDeps, start, status, stop } from './daemon.js'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const d = realDeps(root)
const cmd = process.argv[2]
try {
  if (cmd === 'start') console.log(start(d))
  else if (cmd === 'stop') console.log(await stop(d))
  else if (cmd === 'status') console.log(status(d))
  else throw new Error('usage: daemon-cli start|stop|status')
} catch (e) {
  console.error((e as Error).message)
  process.exitCode = 1
}
