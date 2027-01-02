import { createServer } from 'node:net'
import { once } from 'node:events'
import { memberLocalDockerLifecycle, nativeProviderEgress } from '@learnn/execution'
import { readTrustedPolicyFile } from '../member-session-policy.js'
import { composeSharedPersonalBroker } from './personal-broker.js'
import { personalBrokerPolicyFile, personalBrokerSocket } from './personal-broker-paths.js'
import { parsePersonalBrokerPolicy } from './personal-broker-policy.js'
import { memberTerminalIdentity, sharedMemberTerminal } from './personal-member-terminal.js'

function inheritedControllerFd() {
  if (
    process.env['LISTEN_PID'] !== String(process.pid) ||
    process.env['LISTEN_FDS'] !== '1' ||
    process.env['LISTEN_FDNAMES'] !== 'controller'
  )
    throw Error('Personal broker socket unavailable')
  return 3
}

async function serve() {
  const fd = inheritedControllerFd()
  const raw = await readTrustedPolicyFile(personalBrokerPolicyFile)
  const policy = parsePersonalBrokerPolicy(JSON.parse(raw))
  const server = createServer()
  const claude = policy.enabled ? policy.claude : undefined
  const uidFor = memberTerminalIdentity(claude?.members ?? [])
  const broker = await composeSharedPersonalBroker(
    {
      privateRoot: policy.privateRoot,
      channelStateRoot: policy.channelStateRoot,
      channels: policy.channels,
      boundary: {
        image: policy.nativeImage,
        egress: claude ? 'unix-egress' : 'none',
        ...(claude && {
          sharedClaudeTerminal: sharedMemberTerminal(uidFor),
          openEgress: nativeProviderEgress({ 'claude-code': claude.hosts }),
        }),
      },
      lifecycle: await memberLocalDockerLifecycle(personalBrokerPolicyFile),
      ...(claude && {
        claude: {
          binary: claude.binary,
          model: claude.model,
          approvalReference: claude.approvalReference,
        },
      }),
    },
    server,
    { inherited: { path: personalBrokerSocket, fd } },
    {
      enabled: policy.enabled,
      memberAllowed: owner => uidFor(owner) !== undefined,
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
