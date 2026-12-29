import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, expect, it } from 'vitest'
import { testTempDir } from './temp-dir.js'

const owned: string[] = []

it('allocates distinct usable directories for one test', () => {
  const first = testTempDir('agent-fixture-')
  const second = testTempDir('agent-fixture-')
  owned.push(first, second)
  expect(first).not.toBe(second)
  writeFileSync(join(first, 'fixture'), 'test')
  expect(existsSync(second)).toBe(true)
})

it.fails('registers cleanup even when the owning test throws', () => {
  const path = testTempDir('agent-fixture-')
  owned.push(path)
  writeFileSync(join(path, 'partial'), 'test')
  throw new Error('intentional test failure')
})

afterAll(() => {
  expect(owned).toHaveLength(3)
  expect(owned.filter(existsSync)).toEqual([])
})
