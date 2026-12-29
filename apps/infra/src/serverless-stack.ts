import { fileURLToPath } from 'node:url'
import { CfnOutput, Duration, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib'
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb'
import * as iam from 'aws-cdk-lib/aws-iam'
import * as lambda from 'aws-cdk-lib/aws-lambda'
import * as nodejs from 'aws-cdk-lib/aws-lambda-nodejs'
import * as sources from 'aws-cdk-lib/aws-lambda-event-sources'
import * as sqs from 'aws-cdk-lib/aws-sqs'
import type { Construct } from 'constructs'
import { createArchive } from './archive.js'
import { createConsoleSite } from './console.js'
import { createRunner, grantWorker, readRunnerConfig } from './runner.js'

/** SSM SecureString holding the service env as a JSON object; created by the operator (ADR-007). */
export const ENV_PARAMETER = '/foo-tag/serverless/env'
/** One SecureString per key saved in the console (ADR-018). */
const KEYS_PATH = '/foo-tag/serverless/keys'

const ROOT = fileURLToPath(new URL('../../../', import.meta.url))
const handlerEntry = (name: string) => `${ROOT}apps/service/src/lambda/${name}.ts`

const WORKER_TIMEOUT = Duration.minutes(15)

/** The ingress claims raw events and writes missing declared bindings; the worker runs the core. */
const INGRESS_TABLE_ACTIONS = [
  'dynamodb:DescribeTable',
  'dynamodb:GetItem',
  'dynamodb:PutItem',
  'dynamodb:UpdateItem',
]
/** What the console does on which partitions: the rest of the table (chat data) stays out of its reach. */
const CONSOLE_ACCESS = [
  {
    // Console users and sessions, identity links.
    actions: ['dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:DeleteItem'],
    partitions: [
      'CONSOLE_USERS',
      'CONSOLE_SESSIONS',
      'IDLINK_USERS',
      'IDLINK_ACCOUNTS',
      'IDLINK_REDEEMED',
    ],
  },
  {
    // Org admins and channel admin grants.
    actions: [
      'dynamodb:GetItem',
      'dynamodb:UpdateItem',
      'dynamodb:DeleteItem',
      'dynamodb:ConditionCheckItem',
    ],
    partitions: ['ORG_ROLES', 'ALLOWLIST'],
  },
  {
    // The users and roles list.
    actions: ['dynamodb:Query'],
    partitions: ['CONSOLE_USERS', 'IDLINK_ACCOUNTS', 'ALLOWLIST'],
  },
  {
    // Provider and Connector settings, provider caps, Connector availability (#157).
    actions: ['dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:Query'],
    partitions: ['CONFIG', 'BUDGET_PROVIDER_CAPS', 'CONN_STATE'],
  },
  {
    // An empty cap removes the cap.
    actions: ['dynamodb:DeleteItem'],
    partitions: ['BUDGET_PROVIDER_CAPS'],
  },
  {
    // What Tune shows; a save goes through the queue, and the worker writes it.
    actions: ['dynamodb:GetItem'],
    partitions: ['THREAD_SETTINGS'],
  },
  {
    // Channel defaults: apart from the CONFIG partition, which holds bindings and provider settings.
    actions: ['dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:Query'],
    partitions: ['CHANNEL_DEFAULTS'],
  },
  {
    // Environments and the org default; a write is a transaction with the lock on the name.
    actions: [
      'dynamodb:GetItem',
      'dynamodb:PutItem',
      'dynamodb:DeleteItem',
      'dynamodb:ConditionCheckItem',
      'dynamodb:Query',
    ],
    partitions: ['ENVIRONMENTS'],
  },
  {
    // The dashboard: costs, alerts and running work.
    actions: ['dynamodb:Query'],
    partitions: [
      'BLOCKS',
      'BUDGET_CAP_ALERTS',
      'BUDGET_PROVIDER_CAPS',
      'CONN_STATE',
      'LEDGER#month',
      'THREAD_RUNS',
    ],
  },
]
/**
 * Partitions holding message text, operation inputs and run texts: the dashboard reads who, where
 * and when. The attributes are the keys plus those the DynamoDB adapter projects.
 */
const CONSOLE_PROJECTED = {
  partitions: ['INPUTS', 'OPS', 'RUN_CHECKPOINTS'],
  attributes: [
    'pk',
    'sk',
    // INPUTS
    'teamId',
    'channelId',
    'eventId',
    'threadTs',
    'authorId',
    'eventTs',
    'state',
    'consumedAt',
    'revokedAt',
    'passive',
    // OPS
    'runId',
    'type',
    'status',
    'plannedAt',
    // RUN_CHECKPOINTS
    'conversation',
    'startedAt',
  ],
}
const WORKER_TABLE_ACTIONS = [
  ...INGRESS_TABLE_ACTIONS,
  'dynamodb:DeleteItem',
  'dynamodb:Query',
  'dynamodb:ConditionCheckItem',
]

function createQueues(scope: Construct): sqs.Queue {
  const dlq = new sqs.Queue(scope, 'Dlq', { fifo: true, retentionPeriod: Duration.days(14) })
  return new sqs.Queue(scope, 'Queue', {
    fifo: true,
    // A message stays invisible for a few full runs before a redelivery.
    visibilityTimeout: Duration.seconds(WORKER_TIMEOUT.toSeconds() * 6),
    deadLetterQueue: { queue: dlq, maxReceiveCount: 3 },
  })
}

/** Caps a flood of requests to a public URL (cost + availability). */
const PUBLIC_CONCURRENCY = 10

function createFunction(
  scope: Construct,
  id: string,
  props: Pick<
    nodejs.NodejsFunctionProps,
    'memorySize' | 'timeout' | 'environment' | 'reservedConcurrentExecutions'
  > & {
    entry: string
  },
): nodejs.NodejsFunction {
  return new nodejs.NodejsFunction(scope, id, {
    ...props,
    runtime: lambda.Runtime.NODEJS_22_X,
    architecture: lambda.Architecture.ARM_64,
    handler: 'handler',
    projectRoot: ROOT,
    depsLockFilePath: `${ROOT}pnpm-lock.yaml`,
    bundling: {
      format: nodejs.OutputFormat.ESM,
      target: 'node22',
      minify: true,
      mainFields: ['module', 'main'],
      // CJS dependencies call `require` from an ES module bundle.
      banner: "import{createRequire}from'module';const require=createRequire(import.meta.url);",
    },
  })
}

/** Roles scoped to the one table and the one parameter: no wildcard action or resource. */
function grantAccess(
  fn: nodejs.NodejsFunction,
  actions: string[],
  table: dynamodb.Table,
  parameter: string,
) {
  fn.addToRolePolicy(new iam.PolicyStatement({ actions, resources: [table.tableArn] }))
  fn.addToRolePolicy(
    new iam.PolicyStatement({ actions: ['ssm:GetParameter'], resources: [parameter] }),
  )
}

const grantPartitions = (
  fn: nodejs.NodejsFunction,
  table: dynamodb.Table,
  actions: string[],
  partitions: string[],
) =>
  fn.addToRolePolicy(
    new iam.PolicyStatement({
      actions,
      resources: [table.tableArn],
      conditions: { 'ForAllValues:StringEquals': { 'dynamodb:LeadingKeys': partitions } },
    }),
  )

function grantIngress(fn: nodejs.NodejsFunction, table: dynamodb.Table, parameter: string) {
  grantAccess(fn, INGRESS_TABLE_ACTIONS, table, parameter)
  // The channel gate lists the stored bindings (#176).
  grantPartitions(fn, table, ['dynamodb:Query'], ['CONFIG'])
}

/**
 * Slack on Lambda: a Function URL ingress acks and enqueues on SQS FIFO; a worker runs the core
 * on DynamoDB. Idle cost is storage only. Separate from the EC2 stacks, which stay unchanged.
 */
function createTable(scope: Construct): dynamodb.Table {
  return new dynamodb.Table(scope, 'Table', {
    partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
    sortKey: { name: 'sk', type: dynamodb.AttributeType.STRING },
    billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
    timeToLiveAttribute: 'ttl',
    removalPolicy: RemovalPolicy.RETAIN,
  })
}

const parameterArn = (stack: Stack, name: string) =>
  stack.formatArn({ service: 'ssm', resource: 'parameter', resourceName: name.slice(1) })

const grantKeys = (fn: nodejs.NodejsFunction, actions: string[], keys: string) =>
  fn.addToRolePolicy(new iam.PolicyStatement({ actions, resources: [keys] }))

interface ConsoleResources {
  environment: Record<string, string>
  table: dynamodb.Table
  parameter: string
  /** ARN of the parameters holding the keys. */
  keys: string
  queue: sqs.Queue
}

function createConsole(
  scope: Construct,
  { environment, table, parameter, keys, queue }: ConsoleResources,
) {
  const api = createFunction(scope, 'ConsoleApi', {
    entry: handlerEntry('console'),
    memorySize: 512,
    // Saving a key asks the provider or the MCP server first (10 s).
    timeout: Duration.seconds(25),
    reservedConcurrentExecutions: PUBLIC_CONCURRENCY,
    environment: { ...environment, QUEUE_URL: queue.queueUrl, KEYS_PATH },
  })
  // DescribeTable has no leading key: it cannot sit under the partition condition.
  grantAccess(api, ['dynamodb:DescribeTable'], table, parameter)
  for (const { actions, partitions } of CONSOLE_ACCESS)
    grantPartitions(api, table, actions, partitions)
  // Write-only but for the two below: the console can replace a key, never read one back.
  grantKeys(api, ['ssm:PutParameter'], keys)
  // Except the GitHub App key: read to check the repositories, deleted once replaced (#177).
  const githubAppKeys = parameterArn(Stack.of(scope), `${KEYS_PATH}/github-app/*`)
  grantKeys(api, ['ssm:GetParameter', 'ssm:DeleteParameter'], githubAppKeys)
  // And the Slack bot token: it looks channels up and checks the connection (#174).
  const botToken = parameterArn(Stack.of(scope), `${KEYS_PATH}/slack/bot-token`)
  grantKeys(api, ['ssm:GetParameter'], botToken)
  api.addToRolePolicy(
    new iam.PolicyStatement({
      actions: ['dynamodb:Query'],
      resources: [table.tableArn],
      conditions: {
        'ForAllValues:StringEquals': {
          'dynamodb:LeadingKeys': CONSOLE_PROJECTED.partitions,
          'dynamodb:Attributes': CONSOLE_PROJECTED.attributes,
        },
        // Without it a query that names no attribute would return them all.
        StringEquals: { 'dynamodb:Select': 'SPECIFIC_ATTRIBUTES' },
      },
    }),
  )
  queue.grantSendMessages(api)
  createConsoleSite(scope, api.addFunctionUrl({ authType: lambda.FunctionUrlAuthType.NONE }))
}

/** The ingress is public: of the keys, it reads only the one secret it verifies with. */
function createIngressFunction(stack: Stack, environment: Record<string, string>) {
  const ingress = createFunction(stack, 'Ingress', {
    entry: handlerEntry('ingress'),
    memorySize: 512,
    timeout: Duration.seconds(10),
    reservedConcurrentExecutions: PUBLIC_CONCURRENCY,
    environment: { ...environment, KEYS_PATH },
  })
  const secret = parameterArn(stack, `${KEYS_PATH}/slack/signing-secret`)
  grantKeys(ingress, ['ssm:GetParameter'], secret)
  return ingress
}

export class ServerlessStack extends Stack {
  constructor(scope: Construct, id: string, props: StackProps = {}) {
    super(scope, id, props)
    createArchive(this)
    const table = createTable(this)
    const queue = createQueues(this)
    const parameter = parameterArn(this, ENV_PARAMETER)
    const keys = parameterArn(this, `${KEYS_PATH}/*`)
    const environment = { DYNAMODB_TABLE: table.tableName, ENV_PARAMETER }

    const ingress = createIngressFunction(this, { ...environment, QUEUE_URL: queue.queueUrl })
    const runner = createRunner(this, {
      scope: this,
      config: readRunnerConfig(this.node),
      table,
      tableActions: WORKER_TABLE_ACTIONS,
      envParameterArn: parameter,
      envParameter: ENV_PARAMETER,
      keysPath: KEYS_PATH,
      botTokenArn: parameterArn(this, `${KEYS_PATH}/slack/bot-token`),
    })
    const worker = createFunction(this, 'Worker', {
      entry: handlerEntry('worker'),
      memorySize: 1024,
      timeout: WORKER_TIMEOUT,
      environment: {
        ...environment,
        KEYS_PATH,
        QUEUE_URL: queue.queueUrl,
        MAX_RUN_MINUTES: String(this.node.tryGetContext('maxRunMinutes') ?? 60),
        RUNNER_QUEUE_URL: runner.queue.queueUrl,
        RUNNER_INSTANCE_ID: runner.instance.instanceId,
      },
    })
    grantWorker(runner, worker)
    grantIngress(ingress, table, parameter)
    grantAccess(worker, WORKER_TABLE_ACTIONS, table, parameter)
    grantKeys(worker, ['ssm:GetParameter'], keys)
    queue.grantSendMessages(ingress)
    queue.grantSendMessages(worker)
    worker.addEventSource(new sources.SqsEventSource(queue, { batchSize: 1 }))

    const url = ingress.addFunctionUrl({ authType: lambda.FunctionUrlAuthType.NONE })
    new CfnOutput(this, 'IngressUrl', { value: url.url })

    const consoleEnv = { ...environment, INGRESS_URL: url.url }
    createConsole(this, { environment: consoleEnv, table, parameter, keys, queue })
  }
}
