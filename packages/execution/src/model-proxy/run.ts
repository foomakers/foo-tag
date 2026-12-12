import { randomBytes, randomUUID } from 'node:crypto'
import { chmod, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import type Database from 'better-sqlite3'
import { ProxyAuditStore } from './audit-store.js'
import { anthropicForwarder } from './anthropic-forwarder.js'
import { issueCapability } from './capability.js'
import { modelGate, type BudgetContract } from './gate.js'
import { listenModelSocket } from './server.js'

export const modelSocketPath = '/run/model-proxy.sock'
export interface RunGeneration {
  readonly id: string
  readonly generation: number
}

interface ModelProxyOptions {
  db: Database.Database
  budget: BudgetContract
  socketRoot: string
  model: string
  apiKey: string
  ttlMs: number
  transport?: typeof fetch
}

export function createModelProxy({
  db,
  budget,
  socketRoot,
  model,
  apiKey,
  ttlMs,
  transport,
}: ModelProxyOptions) {
  if (!budget) throw new Error('model proxy requires a budget')
  if (!model.trim() || !Number.isSafeInteger(ttlMs) || ttlMs <= 0)
    throw new Error('invalid model proxy configuration')
  const store = new ProxyAuditStore(db)
  const forward = anthropicForwarder(apiKey, transport)
  return {
    open: () =>
      openModelLease(socketRoot, model, (job, run, token) => {
        const context = { job, run: run.id, generation: run.generation }
        const cap = issueCapability(context, Date.now() + ttlMs, token)
        return modelGate({
          context,
          cap,
          model,
          budget,
          countTokens: forward.countTokens,
          inputBound: forward.inputBound,
          audit: row => store.append(row),
          forward,
          now: Date.now,
        })
      }),
  }
}

async function openModelLease(
  socketRoot: string,
  model: string,
  activate: (job: string, run: RunGeneration, token: string) => ReturnType<typeof modelGate>,
) {
  const dir = await mkdtemp(join(socketRoot, 'model-'))
  const hostPath = join(dir, 's')
  const token = randomBytes(32).toString('hex')
  let gate: ReturnType<typeof modelGate> | undefined
  let closing: Promise<void> | undefined
  let stop: (() => Promise<void>) | undefined
  const close = () => {
    gate = undefined
    return (closing ??= (async () => {
      try {
        await stop?.()
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    })())
  }
  try {
    stop = await listenModelSocket(hostPath, (req, signal) =>
      gate ? gate(req, signal) : Promise.resolve(new Response(null, { status: 403 })),
    )
    // A private host directory encloses the inode mounted for container uid 10001.
    await chmod(hostPath, 0o666)
  } catch (error) {
    await close()
    throw error
  }
  return {
    model,
    token,
    socket: { hostPath, containerPath: modelSocketPath },
    close,
    activate(job: string, run: RunGeneration = { id: randomUUID(), generation: 1 }) {
      if (closing || gate) throw new Error('model proxy lease already activated or closed')
      gate = activate(job, run, token)
    },
  }
}

export type RunModelProxy = ReturnType<typeof createModelProxy>
export type ModelLease = Awaited<ReturnType<RunModelProxy['open']>>
