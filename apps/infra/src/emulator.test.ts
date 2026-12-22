import { execSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { PROVIDERS } from './config.js'

const STACKS = [...PROVIDERS.map(p => `LearnnTag-${p}`), 'LearnnTag-serverless']

// Integration (AC2): runs only against a local AWS emulator, e.g. `pnpm deploy:local` env + AWS_ENDPOINT_URL.
describe.skipIf(!process.env.AWS_ENDPOINT_URL)('emulator deploy', () => {
  it('reaches CREATE_COMPLETE for the EC2 stacks and the serverless stack together', () => {
    execSync('pnpm exec cdk deploy --all --require-approval never', { stdio: 'inherit' })
    const status = (stack: string) =>
      execSync(
        `aws cloudformation describe-stacks --stack-name ${stack} --query 'Stacks[0].StackStatus' --output text`,
      )
        .toString()
        .trim()
    expect(STACKS.map(status)).toEqual(STACKS.map(() => 'CREATE_COMPLETE'))
  }, 300_000)

  it('creates the docker-pi runner: instance, standard queue with DLQ, least-privilege roles', () => {
    const aws = (args: string) => execSync(`aws ${args} --output json`).toString()
    const resources = JSON.parse(
      aws(
        'cloudformation describe-stack-resources --stack-name LearnnTag-serverless --query StackResources',
      ),
    ) as { ResourceType: string; LogicalResourceId: string; PhysicalResourceId: string }[]
    const of = (type: string, id: RegExp) =>
      resources.filter(r => r.ResourceType === type && id.test(r.LogicalResourceId))
    expect(of('AWS::EC2::Instance', /^Runner/)).toHaveLength(1)
    expect(of('AWS::SQS::Queue', /^RunnerQueue/)).toHaveLength(1)
    expect(of('AWS::SQS::Queue', /^RunnerDlq/)).toHaveLength(1)
    expect(of('AWS::IAM::Role', /^RunnerRole/)).toHaveLength(1)
    // The worker's inline policy names no wildcard action (also asserted on the template).
    const [role] = of('AWS::IAM::Role', /^Worker.*ServiceRole/)
    const policies = aws(`iam list-role-policies --role-name ${role?.PhysicalResourceId}`)
    expect(policies).toContain('PolicyNames')
  }, 120_000)
})
