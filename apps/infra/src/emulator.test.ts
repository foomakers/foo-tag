import { execSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { PROVIDERS } from './config.js'

// Integration (AC2): runs only against a local AWS emulator, e.g. `pnpm deploy:local` env + AWS_ENDPOINT_URL.
describe.skipIf(!process.env.AWS_ENDPOINT_URL)('emulator deploy', () => {
  it('reaches CREATE_COMPLETE for both stacks together', () => {
    execSync('pnpm exec cdk deploy --all --require-approval never', { stdio: 'inherit' })
    const status = (provider: string) =>
      execSync(
        `aws cloudformation describe-stacks --stack-name LearnnTag-${provider} --query 'Stacks[0].StackStatus' --output text`,
      )
        .toString()
        .trim()
    expect(PROVIDERS.map(status)).toEqual(PROVIDERS.map(() => expect.stringMatching(/COMPLETE$/)))
  }, 300_000)
})
