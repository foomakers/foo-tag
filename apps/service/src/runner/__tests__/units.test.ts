import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const unit = (name: string) => readFileSync(new URL(`../${name}`, import.meta.url), 'utf8')

describe('systemd units', () => {
  it('a runner crash powers the instance off', () => {
    expect(unit('runner.service')).toContain('OnFailure=runner-poweroff.service')
    expect(unit('runner-poweroff.service')).toContain('systemctl poweroff')
  })

  it('carries no secret', () => {
    expect(unit('runner.service')).not.toMatch(/KEY|TOKEN|SECRET/)
  })
})
