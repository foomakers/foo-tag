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
})
