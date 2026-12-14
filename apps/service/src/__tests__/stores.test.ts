import { afterEach, expect, it, vi } from 'vitest'
import { revokeRun } from '@learnn/execution'
import { InMemoryRunCapabilityStore } from '../stores.js'

afterEach(() => {
  vi.useRealTimers()
})

it('r8-14 denies expired capabilities, even at the expiry boundary', async () => {
  vi.useFakeTimers()
  const store = new InMemoryRunCapabilityStore()
  const run = { runId: 'r', jobId: 'j', generation: 1, token: 't' }
  store.issue({ ...run, expiresAt: Date.now() - 1 }, ['github:read'])
  expect(await store.isCapabilityValid('r')).toBe(false)
  store.issue({ ...run, expiresAt: Date.now() + 10 }, ['github:read'])
  expect(await store.isCapabilityValid('r')).toBe(true)
  vi.advanceTimersByTime(10)
  expect(await store.isCapabilityValid('r')).toBe(false)
  expect(store['grants'].size).toBe(0)
  expect(store['capabilities'].size).toBe(0)
})

it('r8-14 leaves no entries after repeated revocation', async () => {
  const store = new InMemoryRunCapabilityStore()
  store.issue({ runId: 'r', jobId: 'j', generation: 1, token: 't', expiresAt: Date.now() + 1000 }, [
    'github:read',
  ])
  await revokeRun('r', store)
  await revokeRun('r', store)
  expect(store['grants'].size).toBe(0)
  expect(store['capabilities'].size).toBe(0)
})
