import { Match, Template } from 'aws-cdk-lib/assertions'
import { describe, expect, it } from 'vitest'
import { withTestAssembly } from './__tests__/test-assembly.js'
import { PROVIDERS, readConfig } from './config.js'
import { ServerlessStack } from './serverless-stack.js'
import { TagStack } from './stack.js'

describe.each([...PROVIDERS, 'serverless'] as const)('%s archive', provider => {
  const synth = (context: Record<string, unknown>) =>
    withTestAssembly({ context: { 'aws:cdk:bundling-stacks': [], ...context } }, app =>
      Template.fromStack(
        provider === 'serverless'
          ? new ServerlessStack(app, 'Test')
          : new TagStack(app, 'Test', { config: readConfig(app.node, provider) }),
      ),
    )

  it.each([
    { context: {}, days: 30 },
    { context: { patchRetentionDays: '7' }, days: 7 },
  ])('expires only patches after $days days in a private retained bucket', ({ context, days }) => {
    const template = synth(context)
    template.resourceCountIs('AWS::S3::Bucket', provider === 'serverless' ? 2 : 1)
    const bucket = template.getResourceId('AWS::S3::Bucket', {
      DeletionPolicy: 'Retain',
      UpdateReplacePolicy: 'Retain',
      Properties: {
        PublicAccessBlockConfiguration: {
          BlockPublicAcls: true,
          BlockPublicPolicy: true,
          IgnorePublicAcls: true,
          RestrictPublicBuckets: true,
        },
        VersioningConfiguration: Match.absent(),
        LifecycleConfiguration: {
          Rules: [{ Status: 'Enabled', Prefix: 'patches/', ExpirationInDays: days }],
        },
      },
    })
    template.hasOutput('*', { Value: { Ref: bucket } })
  })

  it.each(['0', '-1', '1.5', 'abc'])('rejects invalid patchRetentionDays %s', value => {
    expect(() => synth({ patchRetentionDays: value })).toThrow('patchRetentionDays')
  })
})
