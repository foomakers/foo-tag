import { describe, it, expect } from 'vitest'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

// r2-g3 / r1-7: pipeline.ts must pass the adopted formatter gate (prettier-check).
const root = fileURLToPath(new URL('../../../../', import.meta.url))

const check = (file: string) =>
  spawnSync('node_modules/.bin/prettier-check', [file], {
    cwd: root,
    encoding: 'utf8',
    timeout: 60_000,
  })

describe('format gate', () => {
  it('r2-g3-w1: pipeline.ts passes prettier-check', () => {
    expect(check('packages/session/src/pipeline.ts').status).toBe(0)
  })
  it('r2-g3-c1: control, index.ts passes prettier-check', () => {
    expect(check('packages/session/src/index.ts').status).toBe(0)
  })
})
