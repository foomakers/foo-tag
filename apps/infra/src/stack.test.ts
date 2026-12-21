import { App } from 'aws-cdk-lib'
import { Match, Template } from 'aws-cdk-lib/assertions'
import { describe, expect, it } from 'vitest'
import { PROVIDERS, readConfig } from './config.js'
import { TagStack } from './stack.js'

const synth = (provider: (typeof PROVIDERS)[number], context: Record<string, string> = {}) => {
  const app = new App({ context })
  return Template.fromStack(new TagStack(app, 'Test', { config: readConfig(app.node, provider) }))
}

const userData = (template: Template) =>
  JSON.stringify(
    Object.values(template.findResources('AWS::EC2::Instance'))[0]?.Properties.UserData,
  )

describe.each(PROVIDERS)('TagStack %s', provider => {
  const template = synth(provider)

  it('runs one always-on instance with encrypted disk and IMDSv2', () => {
    template.resourceCountIs('AWS::EC2::Instance', 1)
    template.hasResourceProperties('AWS::EC2::Instance', {
      BlockDeviceMappings: [{ Ebs: Match.objectLike({ Encrypted: true }) }],
    })
    template.hasResourceProperties('AWS::EC2::LaunchTemplate', {
      LaunchTemplateData: { MetadataOptions: { HttpTokens: 'required' } },
    })
  })

  it('exposes no inbound port and no NAT gateway', () => {
    const groups = Object.values(template.findResources('AWS::EC2::SecurityGroup'))
    expect(groups.map(group => group.Properties.SecurityGroupIngress)).toEqual([undefined])
    template.resourceCountIs('AWS::EC2::SecurityGroupIngress', 0)
    template.resourceCountIs('AWS::EC2::NatGateway', 0)
  })
})

describe('provider differences', () => {
  it('uses distinct launch template names so both stacks deploy together', () => {
    const app = new App()
    const stacks = PROVIDERS.map(
      provider =>
        new TagStack(app, `LearnnTag-${provider}`, { config: readConfig(app.node, provider) }),
    )
    const names = stacks.map(stack => {
      const found = Template.fromStack(stack).findResources('AWS::EC2::LaunchTemplate')
      return Object.values(found)[0]?.Properties.LaunchTemplateName
    })
    expect(new Set(names).size).toBe(PROVIDERS.length)
  })

  it('installs Docker only for docker-pi', () => {
    expect(userData(synth('docker-pi'))).toContain('docker')
    expect(userData(synth('managed-agents'))).not.toContain('docker')
  })

  it('sizes the host per provider, overridable by context', () => {
    const type = (template: Template, InstanceType: string) =>
      template.hasResourceProperties('AWS::EC2::Instance', { InstanceType })
    type(synth('docker-pi'), 't4g.medium')
    type(synth('managed-agents'), 't4g.small')
    type(synth('docker-pi', { instanceType: 't4g.large' }), 't4g.large')
  })

  it('rejects a volume size that is not a positive integer', () => {
    expect(() => synth('docker-pi', { volumeGib: 'abc' })).toThrow('volumeGib')
  })
})
