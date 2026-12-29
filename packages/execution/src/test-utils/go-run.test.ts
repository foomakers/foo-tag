import { expect, it, onTestFinished } from 'vitest'
import type { SandboxSnapshot } from '@learnn/shared'
import { openSqliteStorage } from '@learnn/storage-sqlite'
import { openGoRun } from './go-run.js'

it('checks the launcher capability and budget before a scripted Go request', async () => {
  const { ports, close } = openSqliteStorage()
  onTestFinished(close)
  const audit = ports.execution.modelAudit
  const snapshot: SandboxSnapshot = {
    environmentId: 'go',
    agent: 'pi',
    provider: 'opencode-go',
    model: 'minimax-m3',
    setupScript: '',
    variables: [],
  }
  const calls: string[] = []
  const run = await openGoRun(
    snapshot,
    {
      keyFor: async () => 'fixture-key',
      transport: async url => {
        calls.push(String(url))
        return new Response(null, { status: 500 })
      },
    },
    { requiresInputBound: () => false, check: () => ({ allowed: false }), record: () => {} },
    audit,
  )
  const body = { model: snapshot.model, max_tokens: 10, messages: [] }
  const token = run.command[run.command.indexOf('--') + 2]
  expect(token).toBe(run.lease.token)
  expect((await run.send(body, token)).status).toBe(403)
  run.revoke()
  expect((await run.send(body, token)).status).toBe(403)
  expect((await audit.rows()).map(row => row.outcome)).toEqual([
    'refused-budget',
    'rejected-capability',
  ])
  expect(calls).toEqual([])
})
