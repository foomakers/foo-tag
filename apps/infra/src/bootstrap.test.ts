import { withTestAssembly } from './__tests__/test-assembly.js'
import { Template } from 'aws-cdk-lib/assertions'
import { describe, expect, it } from 'vitest'
import { PROVIDERS, readConfig } from './config.js'
import { TagStack } from './stack.js'

describe.each(PROVIDERS)('bootstrap %s', provider => {
  const template = withTestAssembly({}, app =>
    Template.fromStack(new TagStack(app, 'Test', { config: readConfig(app.node, provider) })),
  )
  const script = JSON.stringify(template.findResources('AWS::EC2::Instance'))

  it('installs pnpm without corepack, which AL2023 Node does not ship', () => {
    expect(script).not.toContain('corepack')
    expect(script).toContain('nodejs22-npm')
    expect(script).toContain('npm install -g pnpm@12.15.0')
  })
})
