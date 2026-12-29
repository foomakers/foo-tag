import { Duration, type Stack } from 'aws-cdk-lib'
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb'
import * as ec2 from 'aws-cdk-lib/aws-ec2'
import * as iam from 'aws-cdk-lib/aws-iam'
import * as sqs from 'aws-cdk-lib/aws-sqs'
import type { Construct } from 'constructs'

export interface RunnerConfig {
  instanceType: string
  volumeGib: number
  idleStopMinutes: number
  repoUrl: string
  ref: string
}

export function readRunnerConfig(node: Construct['node']): RunnerConfig {
  const idleStopMinutes = Number(node.tryGetContext('idleStopMinutes') ?? 5)
  if (!Number.isFinite(idleStopMinutes) || idleStopMinutes < 0)
    throw new Error('idleStopMinutes must be a non-negative number')
  return {
    instanceType: node.tryGetContext('runnerInstanceType') ?? 't4g.medium',
    volumeGib: Number(node.tryGetContext('volumeGib') ?? 30),
    idleStopMinutes,
    repoUrl: node.tryGetContext('repoUrl') ?? 'https://github.com/foomakers/foo-tag.git',
    ref: node.tryGetContext('ref') ?? 'main',
  }
}

/** Longest a run may keep a request invisible before SQS redelivers it. */
const RUN_VISIBILITY = Duration.hours(6)

/** Operator-created SecureString with the repository clone token (never in template or user data). */
const CLONE_TOKEN_PARAMETER = 'foo-tag/serverless/clone-token'

/** Built once at first boot, then stopped when idle and restarted per run (ADR-012). */
function userData(c: RunnerConfig, env: Record<string, string>, region: string): ec2.UserData {
  const data = ec2.UserData.forLinux()
  const envFile = Object.entries(env)
    .map(([k, v]) => `${k}=${v}`)
    .join('\n')
  data.addCommands(
    'set -euo pipefail',
    'dnf install -y git nodejs22 nodejs22-npm docker',
    'systemctl enable --now docker',
    'npm install -g pnpm@12.15.0',
    'install -d /opt/foo-tag /etc/foo-tag',
    `TOKEN=$(aws ssm get-parameter --name /${CLONE_TOKEN_PARAMETER} --with-decryption --region ${region} --query Parameter.Value --output text)`,
    `GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=http.extraheader GIT_CONFIG_VALUE_0="Authorization: Basic $(printf 'x-access-token:%s' "$TOKEN" | base64 -w0)" git clone ${c.repoUrl} /opt/foo-tag/app`,
    'unset TOKEN',
    `git -C /opt/foo-tag/app checkout ${c.ref}`,
    'cd /opt/foo-tag/app && pnpm install --frozen-lockfile && pnpm turbo run build --filter=@learnn/service...',
    // Only non-secret wiring: the service env (secrets) is read from SSM at start.
    `cat > /etc/foo-tag/runner.env <<'ENV'\n${envFile}\nENV`,
    'cp /opt/foo-tag/app/apps/service/src/runner/runner.service /opt/foo-tag/app/apps/service/src/runner/runner-poweroff.service /etc/systemd/system/',
    'systemctl daemon-reload',
    'systemctl enable --now runner.service',
  )
  return data
}

/** The worker may only start the runner and hand it requests. */
export function grantWorker(
  runner: { queue: sqs.Queue; instanceArn: string },
  worker: iam.IGrantable & { addToRolePolicy(s: iam.PolicyStatement): void },
) {
  worker.addToRolePolicy(
    new iam.PolicyStatement({ actions: ['ec2:StartInstances'], resources: [runner.instanceArn] }),
  )
  runner.queue.grantSendMessages(worker)
}

function createRunnerQueues(scope: Construct) {
  const dlq = new sqs.Queue(scope, 'RunnerDlq', { retentionPeriod: Duration.days(14) })
  return new sqs.Queue(scope, 'RunnerQueue', {
    visibilityTimeout: RUN_VISIBILITY,
    receiveMessageWaitTime: Duration.seconds(20),
    deadLetterQueue: { queue: dlq, maxReceiveCount: 3 },
  })
}

function createRunnerNetwork(scope: Construct) {
  const vpc = new ec2.Vpc(scope, 'RunnerVpc', {
    maxAzs: 1,
    natGateways: 0,
    subnetConfiguration: [{ name: 'public', subnetType: ec2.SubnetType.PUBLIC }],
  })
  // No ingress rules: outbound only (Slack, SQS, SSM, DynamoDB, image pulls).
  return {
    vpc,
    securityGroup: new ec2.SecurityGroup(scope, 'RunnerSg', { vpc, allowAllOutbound: true }),
  }
}

function createRunnerRole(stack: Stack, p: RunnerProps, queue: sqs.Queue) {
  const role = new iam.Role(p.scope, 'RunnerRole', {
    assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
    managedPolicies: [iam.ManagedPolicy.fromAwsManagedPolicyName('AmazonSSMManagedInstanceCore')],
  })
  role.addToPolicy(
    new iam.PolicyStatement({ actions: p.tableActions, resources: [p.table.tableArn] }),
  )
  role.addToPolicy(
    new iam.PolicyStatement({
      actions: ['ssm:GetParameter'],
      resources: [
        p.envParameterArn,
        // The runner mounts repositories, proxies model calls and calls Connectors with these keys.
        ...[
          CLONE_TOKEN_PARAMETER,
          `${p.keysPath.slice(1)}/github-app/*`,
          `${p.keysPath.slice(1)}/provider/*`,
          `${p.keysPath.slice(1)}/connector/*`,
        ].map(resourceName =>
          stack.formatArn({ service: 'ssm', resource: 'parameter', resourceName }),
        ),
      ],
    }),
  )
  role.addToPolicy(
    new iam.PolicyStatement({ actions: ['ssm:GetParameter'], resources: [p.botTokenArn] }),
  )
  queue.grantConsumeMessages(role)
  return role
}

interface RunnerProps {
  scope: Construct
  config: RunnerConfig
  table: dynamodb.Table
  tableActions: string[]
  envParameterArn: string
  envParameter: string
  /** The keys saved in the console: the service, never the sandbox, reads them (ADR-018). */
  keysPath: string
  botTokenArn: string
}

const runnerEnv = (props: RunnerProps, queue: sqs.Queue, region: string) => ({
  DYNAMODB_TABLE: props.table.tableName,
  ENV_PARAMETER: props.envParameter,
  KEYS_PATH: props.keysPath,
  RUNNER_QUEUE_URL: queue.queueUrl,
  IDLE_STOP_MINUTES: String(props.config.idleStopMinutes),
  SANDBOX_PROVIDER: 'docker-pi',
  AWS_REGION: region,
})

/**
 * The docker-pi runner: one Graviton instance (IMDSv2, no inbound, shutdown = stop) that consumes
 * a standard queue and powers itself off when idle.
 */
export function createRunner(stack: Stack, props: RunnerProps) {
  const { scope, config } = props
  const queue = createRunnerQueues(scope)
  const { vpc, securityGroup } = createRunnerNetwork(scope)
  const env = runnerEnv(props, queue, stack.region)
  const instance = new ec2.Instance(scope, 'Runner', {
    vpc,
    securityGroup,
    role: createRunnerRole(stack, props, queue),
    instanceType: new ec2.InstanceType(config.instanceType),
    machineImage: ec2.MachineImage.latestAmazonLinux2023({
      cpuType: ec2.AmazonLinuxCpuType.ARM_64,
    }),
    requireImdsv2: true,
    userData: userData(config, env, stack.region),
    blockDevices: [
      {
        deviceName: '/dev/xvda',
        volume: ec2.BlockDeviceVolume.ebs(config.volumeGib, { encrypted: true }),
      },
    ],
  })
  ;(instance.node.defaultChild as ec2.CfnInstance).instanceInitiatedShutdownBehavior = 'stop'
  const instanceArn = stack.formatArn({
    service: 'ec2',
    resource: 'instance',
    resourceName: instance.instanceId,
  })
  return { queue, instance, instanceArn }
}
