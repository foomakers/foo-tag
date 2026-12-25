import { execFile } from 'node:child_process'
import { cachedSecrets, createLogger, type Logger } from '@learnn/shared'
import { createSlackWebClients } from '@learnn/slack'
import { routeChat, type Chat } from '../chat.js'
import { compose } from '../compose.js'
import { consoleGitHub } from '../github-source.js'
import { currentSlack, withSlack } from '../slack-access.js'
import { createBootstrap, ssmSecrets } from '../lambda/bootstrap.js'
import { claimRun } from './claim.js'
import { dynamoDrainMarkerFromEnv } from './drain.js'
import { executeRequest, stopRun, type ExecuteDeps } from './execute.js'
import { IdleStop, idleStopMs } from './idle.js'
import { runLoop } from './loop.js'
import { sqsRunQueue } from '../lambda/runner-aws.js'
import { KEYS_PATH_ENV, ssmKeys } from '../lambda/ssm-secrets.js'
import { dynamoStopStoreFromEnv } from './stop.js'

/** Power off through the OS: with `InstanceInitiatedShutdownBehavior=stop` the instance stops. */
const powerOff = () => execFile('/usr/bin/systemctl', ['poweroff'], () => {})

/** The config and the chat with the Slack connection in force, read once at start. */
async function connect(env: Record<string, string | undefined>, logger: Logger) {
  const { config, ports } = await createBootstrap({ env, secrets: ssmSecrets(), seed: false })()
  const keysPath = env[KEYS_PATH_ENV]
  const secrets = keysPath ? cachedSecrets(ssmKeys(keysPath)) : undefined
  const access = await currentSlack({ store: ports.config, config, secrets, secret: 'botToken' })()
  if (!access) throw new Error('Slack config is required')
  const chat: Chat = createSlackWebClients(access.value, logger)
  return { config: withSlack(config, access), ports, secrets, chat }
}

/**
 * Runner entry (ADR-012): the single-process core over DynamoDB, serving docker-pi runs that the
 * worker queued. Secrets come from SSM at start; nothing listens for inbound traffic.
 */
export async function main(env: Record<string, string | undefined> = process.env): Promise<void> {
  const queueUrl = env['RUNNER_QUEUE_URL']
  if (!queueUrl) throw new Error('RUNNER_QUEUE_URL is not set')
  const logger = createLogger()
  const { config, ports, secrets, chat } = await connect(env, logger)
  const core = await compose(config, logger, routeChat({ slack: chat }), {
    storage: () => ({ ports, dataDir: '/var/lib/foo-tag' }),
    recovery: false,
    githubTokens: consoleGitHub(config, ports.config, secrets),
    seedEnvironments: false,
  })
  const { jobControl } = core
  const deps: ExecuteDeps = {
    runtimeFor: core.runtimeFor,
    scope: { jobs: jobControl.jobs, pending: jobControl.pending, execution: jobControl.execution },
    provider: jobControl.provider,
    publisher: chat.publisher,
    botName: config.channel.botName,
    runs: ports.session,
    logger,
  }
  const drain = dynamoDrainMarkerFromEnv(env)
  await drain.clear()
  /** Marker first so a worker sees the drain while EC2 still reports `running`; poweroff regardless. */
  const shutdown = async () => {
    await drain.set().catch(error => logger.error({ err: error }, 'drain marker failed'))
    powerOff()
  }
  const abort = new AbortController()
  for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => abort.abort())
  await runLoop({
    queue: sqsRunQueue(queueUrl),
    claim: request => claimRun(ports.integrity, request),
    execute: request => executeRequest(deps, request),
    stops: dynamoStopStoreFromEnv(env),
    stopRun: target => stopRun(deps, target),
    idle: new IdleStop(idleStopMs(env), shutdown),
    signal: abort.signal,
    logger,
  })
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href)
  main().catch(error => {
    console.error(error)
    process.exit(1)
  })
