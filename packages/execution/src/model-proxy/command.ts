import { readFileSync } from 'node:fs'
import type { SandboxSnapshot } from '../environment/start-plan.js'
import type { ConnectorLease } from '../sandbox-connectors/socket.js'
import { piModel } from './pi-model.js'
import type { ModelLease } from './run.js'

// Read per container: the Lambda bundles hold this module but not the scripts.
const script = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')

export function modelCommand(
  lease: Pick<ModelLease, 'model' | 'token' | 'socket'> & Partial<Pick<ModelLease, 'pi'>>,
  /** Container paths of the manifests. */
  skills: readonly string[],
  { setupScript, variables }: Partial<Pick<SandboxSnapshot, 'setupScript' | 'variables'>> = {},
  connectors?: Pick<ConnectorLease, 'token' | 'socket'>,
): string[] {
  const { effort, ...pi } = lease.pi ?? piModel()
  const launcher = script('./pi-launcher.mjs')
  const tools = connectors && {
    socketPath: connectors.socket.containerPath,
    token: connectors.token,
    extension: script('../sandbox-connectors/pi-connectors.mjs'),
  }
  return [
    'node',
    '--input-type=module',
    '-e',
    launcher,
    '--',
    lease.socket.containerPath,
    lease.token,
    lease.model,
    JSON.stringify({ ...pi, setupScript, variables, connectors: tools }),
    '--mode',
    'rpc',
    '--no-session',
    '--no-skills',
    ...(effort ? ['--thinking', effort] : []),
    ...skills.flatMap(skill => ['--skill', skill]),
  ]
}
