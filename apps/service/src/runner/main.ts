import { execFile } from 'node:child_process'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { finishAgentBuild, NodeDockerRuntime } from '@learnn/execution'
import { cachedSecrets, createLogger, type Logger } from '@learnn/shared'
import { createSlackWebClients } from '@learnn/slack'
import { routeChat, telegramChat } from '../chat.js'
import { compose } from '../compose.js'
import { consoleGitHub } from '../github-source.js'
import { currentSlack, withSlack } from '../slack-access.js'
import { createBootstrap, ssmSecrets } from '../lambda/bootstrap.js'
import { repositoriesReader } from '../repositories.js'
import { claimRun } from './claim.js'
import { dynamoDrainMarkerFromEnv } from './drain.js'
import { personalBrokerClient } from './personal-broker-wire.js'
import { personalChannelPolicy, personalChannelsSetting } from './personal-channel-policy.js'
import { admitPersonalRequest } from './personal-request.js'
import { personalRevocationsFromEnv } from './personal-revocations.js'
import { personalBrokerSocket } from './personal-broker-paths.js'
import type { PersonalControllerPort } from './personal-execute.js'
import { executeRequest, stopRun, type ExecuteDeps } from './execute.js'
import { IdleStop, idleStopMs } from './idle.js'
import { runLoop } from './loop.js'
import { sqsRunQueue } from '../lambda/runner-aws.js'
import { KEYS_PATH_ENV, ssmKeys } from '../lambda/ssm-secrets.js'
import { dynamoStopStoreFromEnv } from './stop.js'

const RUNNER_STATE_DIR = '/var/lib/foo-tag'

/** Power off through the OS: with `InstanceInitiatedShutdownBehavior=stop` the instance stops. */
const powerOff = () => execFile('/usr/bin/systemctl', ['poweroff'], () => {})

/** The config and the chat with the Slack connection in force, read once at start. */
async function connect(env: NodeJS.ProcessEnv, logger: Logger) {
  const boot = await createBootstrap({ env, secrets: ssmSecrets(), seed: false })()
  const { ports, env: settings } = boot
  const keysPath = env[KEYS_PATH_ENV]
  const secrets = keysPath ? cachedSecrets(ssmKeys(keysPath)) : undefined
  const source = { store: ports.config, config: boot.config, secrets, secret: 'botToken' as const }
  const access = await currentSlack(source)()
  if (!access) throw new Error('Slack config is required')
  const config = withSlack(boot.config, access)
  const telegram = telegramChat(config, ports, logger)
  const chat = routeChat({
    slack: createSlackWebClients(access.value, logger),
    ...(telegram && { telegram }),
  })
  return { config, ports, settings, secrets, chat }
}

async function runnerShutdown(env: NodeJS.ProcessEnv, logger: Logger) {
  const drain = dynamoDrainMarkerFromEnv(env)
  await drain.clear()
  // Mark the drain before powering off so workers can see it while EC2 still reports running.
  return async () => {
    await drain.set().catch(error => logger.error({ err: error }, 'drain marker failed'))
    powerOff()
  }
}

function abortOnExit(): AbortSignal {
  const abort = new AbortController()
  for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => abort.abort())
  return abort.signal
}

/** Connector keys are stack settings, as for the worker. */
const stackSettings = (settings: NodeJS.ProcessEnv) => ({
  connectorKey: (ref: string) => settings[ref],
  // Whatever the shared settings say, this host runs docker-pi.
  env: { ...settings, SANDBOX_PROVIDER: 'docker-pi', SANDBOX_CHANNEL_PROVIDERS: undefined },
})

function controllerPort(
  stores: Parameters<typeof admitPersonalRequest>[0]['stores'],
  policy: ReturnType<typeof personalChannelPolicy>,
  repositories: ReturnType<typeof repositoriesReader>,
  env: NodeJS.ProcessEnv,
) {
  const revocations = personalRevocationsFromEnv(env)
  return personalBrokerClient(personalBrokerSocket, 0, request =>
    admitPersonalRequest(
      {
        stores,
        revocations,
        repositories,
        approved: async ({ teamId, personal: { provider, channelId } }) =>
          policy.approved(provider, teamId, channelId),
      },
      request,
    ),
  )
}

/**
 * Runner entry (ADR-012): the single-process core over DynamoDB, serving docker-pi runs that the
 * worker queued. Secrets come from SSM at start; nothing listens for inbound traffic.
 */
export async function main(
  env: Record<string, string | undefined> = process.env,
  personal?: PersonalControllerPort,
): Promise<void> {
  const queueUrl = env['RUNNER_QUEUE_URL']
  if (!queueUrl) throw new Error('RUNNER_QUEUE_URL is not set')
  const logger = createLogger()
  const { config, ports, settings, secrets, chat } = await connect(env, logger)
  const policy = personalChannelPolicy(settings[personalChannelsSetting])
  // The isolation self-test proves that a container cannot reach this file: storage is DynamoDB.
  if (settings['DB_PATH']) await writeFile(settings['DB_PATH'], '', { flag: 'a' })
  const { jobControl, runtimeFor, converse } = await compose(config, logger, chat, {
    storage: () => ({ ports, dataDir: RUNNER_STATE_DIR }),
    settlementDir: join(RUNNER_STATE_DIR, 'model-settlements'),
    recovery: false,
    githubTokens: consoleGitHub(config, ports.config, secrets),
    seedEnvironments: false,
    ...stackSettings(settings),
    ...(secrets && { secrets }),
  })
  const repositories = repositoriesReader(config, ports.config)
  const deps: ExecuteDeps = {
    agents: ports.config,
    buildAgent: attemptId => finishAgentBuild(ports.config, attemptId, new NodeDockerRuntime()),
    repositories,
    threads: ports.collaboration.threadSettings,
    runtimeFor,
    scope: { jobs: jobControl.jobs, pending: jobControl.pending, execution: jobControl.execution },
    converse,
    provider: jobControl.provider,
    publisher: chat.publisher,
    botName: config.channel.botName,
    runs: ports.session,
    logger,
    personal: personal ?? controllerPort(ports.collaboration, policy, repositories, env),
    personalOnly: policy.exclusive,
  }
  await runLoop({
    queue: sqsRunQueue(queueUrl),
    claim: request => claimRun(ports.integrity, request),
    execute: request => executeRequest(deps, request),
    stops: dynamoStopStoreFromEnv(env),
    stopRun: target => stopRun(deps, target),
    kept: jobControl.kept,
    idle: new IdleStop(idleStopMs(env), await runnerShutdown(env, logger)),
    signal: abortOnExit(),
    logger,
  })
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href)
  main().catch(error => {
    console.error(error)
    process.exit(1)
  })
