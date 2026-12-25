import { readFileSync } from 'node:fs'
import type { SandboxSnapshot } from '../environment/start-plan.js'
import { piModel } from './pi-model.js'
import type { ModelLease } from './run.js'

const launcher = readFileSync(new URL('./pi-launcher.mjs', import.meta.url), 'utf8')

export function modelCommand(
  lease: Pick<ModelLease, 'model' | 'token' | 'socket'> & Partial<Pick<ModelLease, 'pi'>>,
  /** Container paths of the manifests. */
  skills: readonly string[],
  { setupScript, variables }: Partial<Pick<SandboxSnapshot, 'setupScript' | 'variables'>> = {},
): string[] {
  const { effort, ...pi } = lease.pi ?? piModel()
  return [
    'node',
    '--input-type=module',
    '-e',
    launcher,
    '--',
    lease.socket.containerPath,
    lease.token,
    lease.model,
    JSON.stringify({ ...pi, setupScript, variables }),
    '--mode',
    'rpc',
    '--no-session',
    '--no-skills',
    ...(effort ? ['--thinking', effort] : []),
    ...skills.flatMap(skill => ['--skill', skill]),
  ]
}
