import { readFileSync } from 'node:fs'
import { expect, it, vi } from 'vitest'

vi.mock('node:fs', async original => {
  const actual = await original<typeof import('node:fs')>()
  return { ...actual, readFileSync: vi.fn(actual.readFileSync) }
})

const scripts = () =>
  vi
    .mocked(readFileSync)
    .mock.calls.map(([path]) => String(path))
    .filter(path => path.endsWith('.mjs'))

// The Lambda bundles contain this module but not its scripts: a read on import stops them.
it('reads the scripts of the container only when a container starts', async () => {
  const { modelCommand } = await import('./command.js')
  expect(scripts()).toEqual([])
  const socket = { hostPath: '/h/s', containerPath: '/run/s' }
  modelCommand({ model: 'm', token: 't', socket }, [], {}, { connectors: { token: 'c', socket } })
  expect(scripts()).toEqual([
    expect.stringContaining('pi-launcher.mjs'),
    expect.stringContaining('pi-connectors.mjs'),
  ])
})
