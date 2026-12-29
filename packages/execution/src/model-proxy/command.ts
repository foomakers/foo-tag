import { readFileSync } from 'node:fs'
import { dockerAgents } from '../agents/catalogue.js'
import type { EgressLease } from '../egress-proxy/socket.js'
import type { SandboxSnapshot } from '../environment/start-plan.js'
import type { ConnectorLease } from '../sandbox-connectors/socket.js'
import { piModel } from './pi-model.js'
import type { ModelLease } from './run.js'

// Read per container: the Lambda bundles hold this module but not the scripts.
const script = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')

function launcher(
  lease: Pick<ModelLease, 'token' | 'model' | 'socket'>,
  agent: SandboxSnapshot['agent'] | undefined,
) {
  const auth =
    agent === 'claude-code'
      ? JSON.stringify({
          ANTHROPIC_API_KEY: lease.token,
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        })
      : lease.token
  return [
    'node',
    '--input-type=module',
    '-e',
    script('./pi-launcher.mjs'),
    '--',
    lease.socket.containerPath,
    auth,
    lease.model,
  ]
}

export function modelCommand(
  lease: Pick<ModelLease, 'model' | 'token' | 'socket'> & Partial<Pick<ModelLease, 'pi'>>,
  /** Container paths of the manifests. */
  skills: readonly string[],
  settings: Partial<Pick<SandboxSnapshot, 'agent' | 'setupScript' | 'variables' | 'effort'>> = {},
  {
    connectors,
    egress,
  }: {
    connectors?: Pick<ConnectorLease, 'token' | 'socket'>
    egress?: Pick<EgressLease, 'socket'> | undefined
  } = {},
): string[] {
  const { setupScript, variables, agent } = settings
  const launch = launcher(lease, agent)
  if (agent === 'claude-code') {
    const { command } = dockerAgents[agent]
    return [
      ...launch,
      JSON.stringify({ command, setupScript, variables }),
      ...claudeArgs(settings.effort),
    ]
  }
  const { effort, ...pi } = lease.pi ?? piModel()
  const tools = connectors && {
    socketPath: connectors.socket.containerPath,
    token: connectors.token,
    extension: script('../sandbox-connectors/pi-connectors.mjs'),
  }
  return [
    ...launch,
    JSON.stringify({
      ...{ ...pi, setupScript, variables, connectors: tools },
      egress: egress?.socket.containerPath,
    }),
    '--mode',
    'rpc',
    '--no-session',
    '--no-skills',
    // Skip pi.dev startup checks to avoid spurious network denials.
    ...(egress ? ['--offline'] : []),
    ...(effort ? ['--thinking', effort] : []),
    ...skills.flatMap(skill => ['--skill', skill]),
  ]
}

function claudeArgs(effort: SandboxSnapshot['effort']) {
  return [
    '-p',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--verbose',
    '--bare',
    '--setting-sources',
    '',
    '--strict-mcp-config',
    '--disable-slash-commands',
    '--tools',
    dockerAgents['claude-code'].tools.join(','),
    '--permission-mode',
    'acceptEdits',
    '--no-session-persistence',
    ...(effort ? ['--effort', effort] : []),
  ]
}
