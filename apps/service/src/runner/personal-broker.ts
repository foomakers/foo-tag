import {
  sharedPersonalDeployment,
  type PersonalRunOwner,
  type SharedProviderConfig,
} from '@learnn/execution'
import { composePersonalSubscriptions } from '@learnn/session'
import type { Server } from 'node:net'
import { ownerOf, PersonalBrokerAuthority } from './personal-broker-authority.js'
import { FilePersonalChannelJournal } from './personal-channel-journal.js'
import { SharedPersonalRunner } from './personal-execute.js'
import { servePersonalBroker } from './personal-broker-wire.js'

/** Single trusted non-root service on the EC2. No Slack, SSM, AWS, or repository credentials in its environment. */
export async function composeSharedPersonalBroker(
  config: Omit<SharedProviderConfig, 'approved'>,
  server: Server,
  socketOptions: { uid?: number; inherited?: { path: string; fd: number } },
  {
    enabled = false,
    currentPolicy = async () => true,
    memberAllowed,
  }: {
    enabled?: boolean
    currentPolicy?: () => Promise<boolean>
    memberAllowed: (owner: PersonalRunOwner) => boolean
  },
) {
  if (process.platform !== 'linux' || !process.getuid?.())
    throw Error('Shared native broker requires non-root Linux')
  const authority = new PersonalBrokerAuthority()
  const configuredMember = (owner: PersonalRunOwner) =>
    enabled === true &&
    !!(owner.provider === 'claude-code' ? config.claude : config.codex) &&
    memberAllowed(owner)
  const { deployment, workspace } = await sharedPersonalDeployment({
    ...config,
    approved: async owner =>
      configuredMember(owner) && (await currentPolicy()) && authority.approveOwner(owner),
  })
  const runner = new SharedPersonalRunner({
    sessions: composePersonalSubscriptions(authority.stores, deployment),
    journal: new FilePersonalChannelJournal(config.channelStateRoot),
    workspace,
    admit: async request =>
      configuredMember(ownerOf(request)) && (await currentPolicy()) && authority.admit(request),
  })
  servePersonalBroker(server, authority, runner, socketOptions)
  return { shutdown: () => runner.shutdown() }
}
