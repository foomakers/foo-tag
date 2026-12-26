import { randomUUID } from 'node:crypto'
import type { ModelProxyAudit, SandboxSnapshot } from '@learnn/shared'
import { issueCapability } from '../model-proxy/capability.js'
import { modelCommand } from '../model-proxy/command.js'
import { modelGate, type BudgetContract } from '../model-proxy/gate.js'
import { piModel } from '../model-proxy/pi-model.js'
import { openGoRoute, type OpenCodeGoAccess } from '../model-proxy/routes.js'
import { modelSocketPath } from '../model-proxy/run.js'

/** Exercise a pi lease in memory. Only the socket and the process are omitted. */
export async function openGoRun(
  snapshot: SandboxSnapshot,
  access: OpenCodeGoAccess | undefined,
  budget: BudgetContract,
  audit: ModelProxyAudit,
) {
  const grant = await openGoRoute(snapshot, access)
  const context = { job: 'go-job', run: randomUUID(), generation: 1 }
  const cap = issueCapability(context, Date.now() + 60_000)
  const gate = modelGate({
    ...grant,
    context,
    cap,
    budget,
    audit: row => audit.append(row),
    now: Date.now,
  })
  const socket = { hostPath: '/fixture/socket', containerPath: modelSocketPath }
  const lease = { model: grant.model, pi: piModel(snapshot), token: cap.token, socket }
  const command = modelCommand(lease, [], snapshot)
  return {
    lease,
    command,
    revoke: cap.revoke,
    async send(body: object, token = lease.token) {
      const bytes = Buffer.byteLength(JSON.stringify(body))
      const response = await gate(
        { method: 'POST', path: '/v1/messages', token, beta: undefined, body, bytes },
        new AbortController().signal,
      )
      const { status, statusText, headers } = response
      return { status, statusText, headers: [...headers], text: await response.text() }
    },
  }
}
