import { readFileSync } from 'node:fs'
import type { ModelLease } from './run.js'

const launcher = readFileSync(new URL('./pi-launcher.mjs', import.meta.url), 'utf8')

export function modelCommand(
  lease: Pick<ModelLease, 'model' | 'token' | 'socket'>,
  skills: readonly string[],
): string[] {
  return [
    'node',
    '--input-type=module',
    '-e',
    launcher,
    '--',
    lease.socket.containerPath,
    lease.token,
    lease.model,
    '--mode',
    'rpc',
    '--no-session',
    '--no-skills',
    ...skills.flatMap(skill => ['--skill', '/workspace/' + skill]),
  ]
}
