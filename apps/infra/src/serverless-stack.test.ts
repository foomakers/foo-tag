import { withTestAssembly } from './__tests__/test-assembly.js'
import { Match, Template } from 'aws-cdk-lib/assertions'
import { describe, expect, it } from 'vitest'
import { readConfig } from './config.js'
import { ServerlessStack } from './serverless-stack.js'
import { TagStack } from './stack.js'

/** Bundling is skipped: these assertions are about the template, the bundle test builds for real. */
const synth = (context: Record<string, unknown> = {}) => {
  return withTestAssembly({ context: { 'aws:cdk:bundling-stacks': [], ...context } }, app =>
    Template.fromStack(new ServerlessStack(app, 'Serverless')),
  )
}

const statements = (template: Template) =>
  Object.values(template.findResources('AWS::IAM::Policy')).flatMap(p => {
    const s = p.Properties.PolicyDocument.Statement
    return Array.isArray(s) ? s : [s]
  })
const flat = (v: unknown) => JSON.stringify(v)
/** Our handlers; the CDK asset uploader is a Python function. */
const handlers = (template: Template) =>
  Object.entries(template.findResources('AWS::Lambda::Function')).filter(([, f]) =>
    f.Properties.Runtime.startsWith('nodejs'),
  )
const policyOf = (template: Template, id: RegExp) =>
  Object.entries(template.findResources('AWS::IAM::Policy')).find(([name]) => id.test(name))?.[1]

describe('ServerlessStack', () => {
  const template = synth()

  it('stores everything in one on-demand table that survives stack deletion', () => {
    template.resourceCountIs('AWS::DynamoDB::Table', 1)
    template.hasResource('AWS::DynamoDB::Table', {
      DeletionPolicy: 'Retain',
      UpdateReplacePolicy: 'Retain',
      Properties: {
        BillingMode: 'PAY_PER_REQUEST',
        KeySchema: [
          { AttributeName: 'pk', KeyType: 'HASH' },
          { AttributeName: 'sk', KeyType: 'RANGE' },
        ],
      },
    })
  })

  it('queues on a FIFO queue with a FIFO DLQ after 3 receives', () => {
    template.resourceCountIs('AWS::SQS::Queue', 4)
    template.hasResourceProperties('AWS::SQS::Queue', {
      FifoQueue: true,
      RedrivePolicy: { maxReceiveCount: 3, deadLetterTargetArn: Match.anyValue() },
    })
    template.hasResourceProperties('AWS::SQS::Queue', {
      FifoQueue: true,
      RedrivePolicy: Match.absent(),
    })
  })

  it('feeds the worker one message at a time and gives the queue room for a full run', () => {
    template.hasResourceProperties('AWS::Lambda::EventSourceMapping', { BatchSize: 1 })
    const [fn] = Object.values(template.findResources('AWS::Lambda::Function')).filter(
      f => f.Properties.Handler === 'index.handler' && f.Properties.Timeout > 60,
    )
    const [queue] = Object.values(template.findResources('AWS::SQS::Queue')).filter(
      q => q.Properties.RedrivePolicy,
    )
    expect(queue?.Properties.VisibilityTimeout).toBeGreaterThanOrEqual(fn?.Properties.Timeout)
  })

  it('runs three arm64 Node 22 functions', () => {
    const fns = handlers(template)
    expect(fns).toHaveLength(3)
    for (const [, f] of fns) {
      expect(f.Properties.Architectures).toEqual(['arm64'])
      expect(f.Properties.Runtime).toBe('nodejs22.x')
    }
  })

  it('exposes the ingress and the console API through Function URLs, checked in code', () => {
    template.resourceCountIs('AWS::Lambda::Url', 2)
    template.hasResourceProperties('AWS::Lambda::Url', { AuthType: 'NONE' })
    template.hasOutput('IngressUrl', {})
  })

  it('caps the concurrency of both public functions', () => {
    const capped = handlers(template).filter(
      ([, f]) => f.Properties.ReservedConcurrentExecutions === 10,
    )
    expect(capped.map(([id]) => id.replace(/[0-9A-F]{8}$/, '')).sort()).toEqual([
      'ConsoleApi',
      'Ingress',
    ])
  })

  it('keeps every secret out of the template and the function environment', () => {
    const text = flat(template.toJSON())
    for (const word of [
      'xoxb-',
      'xapp-',
      'sk-ant',
      'SLACK_BOT_TOKEN',
      'SLACK_SIGNING_SECRET',
      'ANTHROPIC_API_KEY',
      'CONSOLE_GOOGLE',
    ])
      expect(text).not.toContain(word)
    const envs = handlers(template).map(([, f]) => f.Properties.Environment?.Variables ?? {})
    for (const env of envs) expect(env.ENV_PARAMETER).toBe('/foo-tag/serverless/env')
  })

  it('scopes every role to its own table, queue and parameter: no wildcard action or resource', () => {
    const all = statements(template)
    expect(all.length).toBeGreaterThan(0)
    for (const s of all) {
      const actions = [s.Action].flat() as string[]
      expect(actions.some(a => a === '*' || a.endsWith(':*'))).toBe(false)
      expect(flat(s.Resource)).not.toMatch(/"\*"|:\*"/)
      expect(flat(s.Resource)).not.toContain('/index/*')
    }
  })

  it('grants the table only to the worker and the ingress, never the queue receive to the ingress', () => {
    const text = flat(statements(template))
    expect(text).toContain('dynamodb:GetItem')
    expect(text).toContain('sqs:SendMessage')
    expect(text).toContain('ssm:GetParameter')
    expect(text).toContain('parameter/foo-tag/serverless/env')
    const ingress = Object.entries(template.findResources('AWS::IAM::Policy')).find(([id]) =>
      /Ingress/.test(id),
    )
    expect(flat(ingress?.[1])).not.toContain('sqs:ReceiveMessage')
  })

  it('lets the worker send to its own queue only, and tells it the queue and the run cap', () => {
    const worker = Object.entries(template.findResources('AWS::IAM::Policy')).find(([id]) =>
      /Worker/.test(id),
    )
    expect(flat(worker?.[1])).toContain('sqs:SendMessage')
    const env = (c = {}) =>
      Object.values(synth(c).findResources('AWS::Lambda::Function'))
        .map(f => f.Properties.Environment?.Variables ?? {})
        .find(v => v.MAX_RUN_MINUTES !== undefined)
    expect(env()?.QUEUE_URL).toBeDefined()
    expect(env()?.MAX_RUN_MINUTES).toBe('60')
    expect(env({ maxRunMinutes: '30' })?.MAX_RUN_MINUTES).toBe('30')
  })

  it('gives the ingress no write access to anything but its queue and table items', () => {
    const ingress = Object.entries(template.findResources('AWS::IAM::Policy')).find(([id]) =>
      /Ingress/.test(id),
    )
    expect(flat(ingress?.[1])).not.toContain('dynamodb:DeleteItem')
  })

  it('lets the ingress list the channel bindings, and query nothing else (#176)', () => {
    const queries = (
      policyOf(template, /^Ingress/)?.Properties.PolicyDocument.Statement as {
        Action: string | string[]
        Condition?: unknown
      }[]
    ).filter(s => flat(s.Action).includes('dynamodb:Query'))
    expect(queries.map(s => s.Condition)).toEqual([
      { 'ForAllValues:StringEquals': { 'dynamodb:LeadingKeys': ['CONFIG'] } },
    ])
  })
})

describe('web console (ADR-015)', () => {
  const template = synth()
  const distribution = () => {
    const [only, ...rest] = Object.values(template.findResources('AWS::CloudFront::Distribution'))
    expect(rest).toEqual([])
    return only?.Properties.DistributionConfig
  }
  const originOf = (behavior: { TargetOriginId: string }) =>
    distribution().Origins.find((o: { Id: string }) => o.Id === behavior.TargetOriginId)

  it('serves site and API from one HTTPS origin', () => {
    const { DefaultCacheBehavior: site, CacheBehaviors, DefaultRootObject } = distribution()
    expect(CacheBehaviors).toHaveLength(1)
    const [api] = CacheBehaviors
    expect(api.PathPattern).toBe('/api/*')
    expect(DefaultRootObject).toBe('index.html')
    expect(flat(originOf(site))).toContain('RegionalDomainName')
    expect(flat(originOf(api))).toMatch(/ConsoleApi.*FunctionUrl/)
    for (const behavior of [site, api])
      expect(behavior.ViewerProtocolPolicy).toBe('redirect-to-https')
    template.hasOutput('ConsoleUrl', {})
  })

  it('never caches the API and forwards cookies, Origin and every method', () => {
    const [api] = distribution().CacheBehaviors
    // Managed policies: CachingDisabled, AllViewerExceptHostHeader.
    expect(api.CachePolicyId).toBe('4135ea2d-6df8-44a3-9df3-4b5a84be39ad')
    expect(api.OriginRequestPolicyId).toBe('b689b0a8-53d0-40ab-baf2-68738e2966ac')
    expect(api.AllowedMethods).toContain('POST')
  })

  it('keeps the bucket private, readable only by this distribution', () => {
    const site = template.getResourceId('AWS::S3::Bucket', {
      DeletionPolicy: 'Delete',
      Properties: {
        LifecycleConfiguration: Match.absent(),
        PublicAccessBlockConfiguration: {
          BlockPublicAcls: true,
          BlockPublicPolicy: true,
          IgnorePublicAcls: true,
          RestrictPublicBuckets: true,
        },
      },
    })
    template.resourceCountIs('AWS::CloudFront::OriginAccessControl', 1)
    const policy = flat(
      template.findResources('AWS::S3::BucketPolicy', { Properties: { Bucket: { Ref: site } } }),
    )
    expect(policy).toContain('cloudfront.amazonaws.com')
    expect(policy).toContain('AWS:SourceArn')
    expect(policy).toContain('aws:SecureTransport')
  })

  it('falls back to the app on page paths only, leaving API errors alone', () => {
    const { DefaultCacheBehavior: site, CacheBehaviors, CustomErrorResponses } = distribution()
    expect(CustomErrorResponses).toBeUndefined()
    expect(CacheBehaviors[0].FunctionAssociations).toBeUndefined()
    expect(site.FunctionAssociations).toHaveLength(1)
    const [fn] = Object.values(template.findResources('AWS::CloudFront::Function'))
    const rewrite = new Function(`${fn?.Properties.FunctionCode}; return handler`)() as (e: {
      request: { uri: string }
    }) => { uri: string }
    const uri = (path: string) => rewrite({ request: { uri: path } }).uri
    expect(uri('/')).toBe('/index.html')
    expect(uri('/sign-in')).toBe('/index.html')
    expect(uri('/canali/C1')).toBe('/index.html')
    expect(uri('/assets/index-1a2b.js')).toBe('/assets/index-1a2b.js')
    expect(uri('/favicon.svg')).toBe('/favicon.svg')
  })

  it('uploads the site with the stack and removes it with the stack', () => {
    template.hasResourceProperties('Custom::CDKBucketDeployment', { RetainOnDelete: false })
  })

  it('gives the API its table access and the one parameter, nothing else', () => {
    const policy = policyOf(template, /^ConsoleApi/)
    const actions = policy?.Properties.PolicyDocument.Statement.flatMap(
      (s: { Action: string | string[] }) => s.Action,
    )
    expect([...new Set(actions)].sort()).toEqual([
      'dynamodb:ConditionCheckItem',
      'dynamodb:DeleteItem',
      'dynamodb:DescribeTable',
      'dynamodb:GetItem',
      'dynamodb:PutItem',
      'dynamodb:Query',
      'dynamodb:UpdateItem',
      'sqs:GetQueueAttributes',
      'sqs:GetQueueUrl',
      'sqs:SendMessage',
      'ssm:DeleteParameter',
      'ssm:GetParameter',
      'ssm:PutParameter',
    ])
  })

  it('lets the console read the GitHub App key and the Slack bot token only (#177, #174)', () => {
    const statements: { Action: string | string[]; Resource: unknown }[] = policyOf(
      template,
      /^ConsoleApi/,
    )?.Properties.PolicyDocument.Statement
    const onSsm = statements
      .filter(s => /ssm:(Get|Delete)/.test(flat(s.Action)))
      .map(s => [s.Action, /parameter(\/foo-tag[^"]*)/.exec(flat(s.Resource))?.[1]])
    expect(onSsm).toEqual([
      ['ssm:GetParameter', '/foo-tag/serverless/env'],
      [['ssm:GetParameter', 'ssm:DeleteParameter'], '/foo-tag/serverless/keys/github-app/*'],
      ['ssm:GetParameter', '/foo-tag/serverless/keys/slack/bot-token'],
    ])
  })

  it('lets the console only write keys and the worker only read them (#157)', () => {
    const onKeys = (id: RegExp) =>
      (
        policyOf(template, id)?.Properties.PolicyDocument.Statement as {
          Action: string
          Resource: unknown
        }[]
      )
        .filter(s => flat(s.Resource).includes('parameter/foo-tag/serverless/keys/*'))
        .map(s => s.Action)
    expect(onKeys(/^ConsoleApi/)).toEqual(['ssm:PutParameter'])
    expect(onKeys(/^Worker/)).toEqual(['ssm:GetParameter'])
    expect(onKeys(/^Ingress/)).toEqual([])
    const paths = handlers(template)
      .filter(([id]) => /^(ConsoleApi|Worker)/.test(id))
      .map(([, f]) => f.Properties.Environment.Variables.KEYS_PATH)
    expect(paths).toEqual(['/foo-tag/serverless/keys', '/foo-tag/serverless/keys'])
  })

  it('lets the ingress and the runner read one Slack secret each (#174)', () => {
    const reads = (id: RegExp) =>
      (
        policyOf(template, id)?.Properties.PolicyDocument.Statement as {
          Action: string
          Resource: unknown
        }[]
      )
        .filter(s => flat(s.Resource).includes('serverless/keys'))
        .map(s => [s.Action, flat(s.Resource).match(/serverless\/keys\/([a-z/*-]+)/g)])
    expect(reads(/^Ingress/)).toEqual([
      ['ssm:GetParameter', ['serverless/keys/slack/signing-secret']],
    ])
    expect(reads(/^RunnerRole/)).toEqual([
      [
        'ssm:GetParameter',
        [
          'serverless/keys/github-app/*',
          'serverless/keys/provider/*',
          'serverless/keys/connector/*',
        ],
      ],
      ['ssm:GetParameter', ['serverless/keys/slack/bot-token']],
    ])
    const [, ingress] = handlers(template).find(([id]) => /^Ingress/.test(id)) ?? []
    expect(ingress?.Properties.Environment.Variables.KEYS_PATH).toBe('/foo-tag/serverless/keys')
    const [runner] = Object.values(template.findResources('AWS::EC2::Instance'))
    expect(flat(runner?.Properties.UserData)).toContain('KEYS_PATH=/foo-tag/serverless/keys')
  })

  it('tells the console the ingress address for the Slack manifest (#174)', () => {
    const [, api] = handlers(template).find(([id]) => /^ConsoleApi/.test(id)) ?? []
    expect(flat(api?.Properties.Environment.Variables.INGRESS_URL)).toMatch(/Ingress.*FunctionUrl/)
  })

  it('gives the console API time for one key check (#157)', () => {
    const [, api] = handlers(template).find(([id]) => /^ConsoleApi/.test(id)) ?? []
    expect(api?.Properties.Timeout).toBe(25)
  })

  it('limits the API to the partitions its pages use (#155, #156, #157, #158, #160, #162)', () => {
    const statements: { Action: string | string[]; Condition?: Record<string, object> }[] =
      policyOf(template, /^ConsoleApi/)?.Properties.PolicyDocument.Statement
    const reach = statements
      .filter(s => /dynamodb:(\w+Item|Query)/.test(flat(s.Action)))
      .map(s => [
        s.Action,
        (s.Condition?.['ForAllValues:StringEquals'] as Record<string, string[]>)[
          'dynamodb:LeadingKeys'
        ],
      ])
    expect(reach).toEqual([
      [
        ['dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:DeleteItem'],
        ['CONSOLE_USERS', 'CONSOLE_SESSIONS', 'IDLINK_USERS', 'IDLINK_ACCOUNTS', 'IDLINK_REDEEMED'],
      ],
      [
        [
          'dynamodb:GetItem',
          'dynamodb:UpdateItem',
          'dynamodb:DeleteItem',
          'dynamodb:ConditionCheckItem',
        ],
        ['ORG_ROLES', 'ALLOWLIST'],
      ],
      ['dynamodb:Query', ['CONSOLE_USERS', 'IDLINK_ACCOUNTS', 'ALLOWLIST']],
      [
        ['dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:Query'],
        ['CONFIG', 'BUDGET_PROVIDER_CAPS', 'CONN_STATE'],
      ],
      ['dynamodb:DeleteItem', ['BUDGET_PROVIDER_CAPS']],
      // Tune reads the thread's settings; only the worker writes them (#159).
      ['dynamodb:GetItem', ['THREAD_SETTINGS']],
      [['dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:Query'], ['CHANNEL_DEFAULTS']],
      [
        [
          'dynamodb:GetItem',
          'dynamodb:PutItem',
          'dynamodb:DeleteItem',
          'dynamodb:ConditionCheckItem',
          'dynamodb:Query',
        ],
        ['ENVIRONMENTS'],
      ],
      [
        'dynamodb:Query',
        [
          'BLOCKS',
          'BUDGET_CAP_ALERTS',
          'BUDGET_PROVIDER_CAPS',
          'CONN_STATE',
          'LEDGER#month',
          'THREAD_RUNS',
        ],
      ],
      ['dynamodb:Query', ['INPUTS', 'OPS', 'RUN_CHECKPOINTS']],
    ])
  })

  it('lets the API see who wrote where, never a message, an operation input or a run text (#160)', () => {
    const statements: { Condition?: Record<string, Record<string, string[]>> }[] = policyOf(
      template,
      /^ConsoleApi/,
    )?.Properties.PolicyDocument.Statement
    const [limited, ...rest] = statements.filter(s => flat(s).includes('"INPUTS"'))
    expect(rest).toEqual([])
    expect(limited?.Condition?.['StringEquals']).toEqual({
      'dynamodb:Select': 'SPECIFIC_ATTRIBUTES',
    })
    const readable = limited?.Condition?.['ForAllValues:StringEquals']?.['dynamodb:Attributes']
    expect(readable).toEqual(expect.arrayContaining(['pk', 'authorId', 'state', 'status']))
    for (const secret of ['text', 'priorText', 'input', 'detail', 'body', 'repositoryNotice'])
      expect(readable).not.toContain(secret)
  })

  it('hands link confirmations to the chat queue, with no signing key in the template (#155)', () => {
    template.hasResourceProperties('AWS::Lambda::Function', {
      Environment: { Variables: Match.objectLike({ QUEUE_URL: Match.anyValue() }) },
      ReservedConcurrentExecutions: 10,
      Role: { 'Fn::GetAtt': [Match.stringLikeRegexp('^ConsoleApi'), 'Arn'] },
    })
    expect(flat(template.toJSON())).not.toContain('LINK_SIGNING_KEY')
  })

  it('lets the table collect expired sessions', () => {
    template.hasResourceProperties('AWS::DynamoDB::Table', {
      TimeToLiveSpecification: { AttributeName: 'ttl', Enabled: true },
    })
  })
})

describe('docker-pi runner (ADR-012)', () => {
  const template = synth()
  const instanceId = () => Object.keys(template.findResources('AWS::EC2::Instance'))[0]

  it('is one Graviton instance with IMDSv2, stop-on-shutdown and no inbound rule', () => {
    template.resourceCountIs('AWS::EC2::Instance', 1)
    template.hasResourceProperties('AWS::EC2::Instance', {
      InstanceType: 't4g.medium',
      InstanceInitiatedShutdownBehavior: 'stop',
      BlockDeviceMappings: [Match.objectLike({ Ebs: Match.objectLike({ Encrypted: true }) })],
    })
    template.hasResourceProperties('AWS::EC2::LaunchTemplate', {})
    const [group] = Object.values(template.findResources('AWS::EC2::SecurityGroup'))
    expect(group?.Properties.SecurityGroupIngress).toBeUndefined()
    template.resourceCountIs('AWS::EC2::SecurityGroupIngress', 0)
  })

  it('hands requests over a standard queue with a DLQ', () => {
    template.hasResourceProperties('AWS::SQS::Queue', {
      FifoQueue: Match.absent(),
      ReceiveMessageWaitTimeSeconds: 20,
      RedrivePolicy: { maxReceiveCount: 3, deadLetterTargetArn: Match.anyValue() },
    })
  })

  it('lets the worker start only the runner and send only to its queue', () => {
    const worker = statements(template).filter(s => flat(s.Action).includes('ec2:StartInstances'))
    expect(worker).toHaveLength(1)
    expect(flat(worker[0]?.Resource)).toContain(instanceId())
    expect(flat(worker[0]?.Action)).not.toContain('ec2:StopInstances')
    const envs = Object.values(template.findResources('AWS::Lambda::Function')).map(f =>
      flat(f.Properties.Environment?.Variables ?? {}),
    )
    expect(envs.filter(e => e.includes('RUNNER_INSTANCE_ID'))).toHaveLength(1)
    expect(envs.filter(e => e.includes('RUNNER_QUEUE_URL'))).toHaveLength(1)
  })

  it('gives the runner role the table, its queue and the parameters, no wildcard', () => {
    const role = Object.entries(template.findResources('AWS::IAM::Policy')).find(([id]) =>
      /RunnerRole/.test(id),
    )
    const text = flat(role?.[1])
    expect(text).toContain('parameter/foo-tag/serverless/keys/provider/*')
    for (const action of [
      'sqs:ReceiveMessage',
      'sqs:DeleteMessage',
      'dynamodb:Query',
      'ssm:GetParameter',
    ])
      expect(text).toContain(action)
    expect(text).not.toContain('sqs:SendMessage')
    expect(text).not.toContain('ec2:')
  })

  it('keeps secrets out of user data and passes the idle window', () => {
    const [instance] = Object.values(template.findResources('AWS::EC2::Instance'))
    const data = flat(instance?.Properties.UserData)
    expect(data).toContain('IDLE_STOP_MINUTES=5')
    // A pi run may use a provider whose key was saved in the console.
    expect(data).toContain('KEYS_PATH=/foo-tag/serverless/keys')
    expect(data).toContain('SANDBOX_PROVIDER=docker-pi')
    for (const word of ['xoxb-', 'sk-ant', 'ANTHROPIC_API_KEY', 'SLACK_BOT_TOKEN'])
      expect(data).not.toContain(word)
  })

  it('limits runner access to console keys to the GitHub App, model providers and Connectors (#177, #163, #164)', () => {
    const [instance] = Object.values(template.findResources('AWS::EC2::Instance'))
    expect(flat(instance?.Properties.UserData)).toContain('KEYS_PATH=/foo-tag/serverless/keys')
    const role = flat(policyOf(template, /RunnerRole/))
    expect(role).toContain('parameter/foo-tag/serverless/keys/github-app/*')
    expect(role).toContain('parameter/foo-tag/serverless/keys/provider/*')
    expect(role).toContain('parameter/foo-tag/serverless/keys/connector/*')
    expect(role).not.toContain('parameter/foo-tag/serverless/keys/*')
    expect(role).not.toMatch(/ssm:(Put|Delete)/)
  })

  it('reads idleStopMinutes from context', () => {
    const t = synth({ idleStopMinutes: 2 })
    expect(flat(Object.values(t.findResources('AWS::EC2::Instance'))[0])).toContain(
      'IDLE_STOP_MINUTES=2',
    )
  })
})

describe('EC2 stacks stay as they are', () => {
  it('synthesizes TagStack without any serverless resource', () => {
    const t = withTestAssembly({}, app =>
      Template.fromStack(new TagStack(app, 'Host', { config: readConfig(app.node, 'docker-pi') })),
    )
    t.resourceCountIs('AWS::Lambda::Function', 0)
    t.resourceCountIs('AWS::DynamoDB::Table', 0)
    t.resourceCountIs('AWS::SQS::Queue', 0)
  })
})
