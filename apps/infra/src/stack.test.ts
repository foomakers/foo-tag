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

  it('bootstraps the service as a systemd unit with the provider set', () => {
    for (const provider of PROVIDERS) {
      const data = userData(synth(provider))
      expect(data).toContain('learnn-tag.service')
      expect(data).toContain(`SANDBOX_PROVIDER=${provider}`)
      expect(data).toContain('apps/service/dist/main.js')
    }
  })

  it('reads the env file from SSM, never embeds secrets', () => {
    const template = synth('docker-pi')
    expect(userData(template)).toContain('ssm get-parameter')
    expect(userData(template)).toContain('/learnn-tag/docker-pi/env')
    template.hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({ Action: 'ssm:GetParameter', Effect: 'Allow' }),
        ]),
      },
    })
  })

  it('clones the repo and ref given by context', () => {
    const data = userData(
      synth('docker-pi', { repoUrl: 'https://example.test/r.git', ref: 'v1.2.3' }),
    )
    expect(data).toContain('https://example.test/r.git')
    expect(data).toContain('v1.2.3')
  })

  it('writes the secret env file under umask 077 (F4)', () => {
    const data = userData(synth('docker-pi'))
    expect(data).toContain('umask 077')
    expect(data.indexOf('umask 077')).toBeLessThan(data.indexOf('/opt/learnn-tag/app/.env'))
  })

  it('fails fast on any bootstrap error (F5)', () => {
    expect(userData(synth('docker-pi'))).toContain('set -euo pipefail')
  })

  it('clones a private repo with a token from SSM, never in the URL (F2)', () => {
    const template = synth('docker-pi')
    const data = userData(template)
    expect(data).toContain('/learnn-tag/docker-pi/clone-token')
    expect(data).toContain('http.extraheader')
    template.hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({ Resource: Match.arrayWith([Match.anyValue(), Match.anyValue()]) }),
        ]),
      },
    })
  })

  it('rejects a volume size that is not a positive integer', () => {
    expect(() => synth('docker-pi', { volumeGib: 'abc' })).toThrow('volumeGib')
  })
})
