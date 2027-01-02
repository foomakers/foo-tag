import { createServer } from 'node:net'
import { once } from 'node:events'
import {
  memberLocalDockerLifecycle,
  nativeProviderEgress,
  type SharedProviderConfig,
} from '@learnn/execution'
import { readTrustedPolicyFile } from '../member-session-policy.js'
import { composeSharedPersonalBroker } from './personal-broker.js'
import { personalBrokerPolicyFile, personalBrokerSocket } from './personal-broker-paths.js'
import { parsePersonalBrokerPolicy } from './personal-broker-policy.js'
import {
  memberTerminalIdentity,
  registeredPersonalMember,
  sharedCodexSignIn,
  sharedMemberTerminal,
} from './personal-member-terminal.js'

function inheritedControllerFd() {
  if (
    process.env['LISTEN_PID'] !== String(process.pid) ||
    process.env['LISTEN_FDS'] !== '1' ||
    process.env['LISTEN_FDNAMES'] !== 'controller'
  )
    throw Error('Personal broker socket unavailable')
  return 3
}

type Policy = ReturnType<typeof parsePersonalBrokerPolicy>

function claudeRoute(claude: Policy['claude']) {
  const member = memberTerminalIdentity(claude?.members ?? [])
  if (!claude) return undefined
  const { binary, model, approvalReference, hosts } = claude
  return {
    route: { binary, model, approvalReference },
    hosts,
    member,
    terminal: sharedMemberTerminal(member),
  }
}

function codexRoute(codex: Policy['codex']) {
  if (!codex) return undefined
  const member = registeredPersonalMember(codex.members, 'codex')
  const { binary, model, approvalReference, appVersion, hostId } = codex
  const signIn = sharedCodexSignIn(member, hostId)
  return { route: { binary, model, approvalReference, appVersion, signIn: () => signIn }, member }
}

function routes(policy: Policy) {
  const claude = policy.enabled ? claudeRoute(policy.claude) : undefined
  const codex = policy.enabled ? codexRoute(policy.codex) : undefined
  const hosts = {
    ...(claude && { 'claude-code': claude.hosts }),
    ...(codex && { codex: ['api.openai.com'] }),
  }
  const boundary: SharedProviderConfig['boundary'] =
    claude || codex
      ? {
          image: policy.nativeImage,
          egress: 'unix-egress',
          openEgress: nativeProviderEgress(hosts),
          ...(claude && { sharedClaudeTerminal: claude.terminal }),
        }
      : { image: policy.nativeImage, egress: 'none' }
  return {
    configuration: {
      boundary,
      ...(claude && { claude: claude.route }),
      ...(codex && { codex: codex.route }),
    },
    memberAllowed: (owner: Parameters<SharedProviderConfig['approved']>[0]) =>
      owner.provider === 'codex' ? !!codex?.member(owner) : claude?.member(owner) !== undefined,
  }
}

async function serve() {
  const fd = inheritedControllerFd()
  const raw = await readTrustedPolicyFile(personalBrokerPolicyFile)
  const policy = parsePersonalBrokerPolicy(JSON.parse(raw))
  const server = createServer()
  const { configuration, memberAllowed } = routes(policy)
  const { privateRoot, channelStateRoot, channels } = policy
  const broker = await composeSharedPersonalBroker(
    {
      ...configuration,
      privateRoot,
      channelStateRoot,
      channels,
      lifecycle: await memberLocalDockerLifecycle(personalBrokerPolicyFile),
    },
    server,
    { inherited: { path: personalBrokerSocket, fd } },
    {
      enabled: policy.enabled,
      memberAllowed,
      currentPolicy: async () =>
        (await readTrustedPolicyFile(personalBrokerPolicyFile).catch(() => undefined)) === raw,
    },
  )
  const shutdown = () => {
    server.close()
    void broker.shutdown().catch(() => {
      process.exitCode = 1
    })
  }
  process.once('SIGTERM', shutdown)
  process.once('SIGINT', shutdown)
  server.listen({ fd })
  await once(server, 'listening')
}

serve().catch(() => {
  console.error('Personal broker startup refused.')
  process.exitCode = 1
})
