import { jobKey } from '@learnn/session'
import type { Logger } from '@learnn/shared'
import type { IdleStop } from './idle.js'
import type { Received, RunQueue } from './queue.js'
import { channelKey } from './personal-request.js'
import type { RunRequest } from './request.js'
import { pollStops, STOP_POLL_MS, type StopStore, type StopTarget } from './stop.js'

/** PRD §Performance: one runner, at most four containers at once. */
export const MAX_CONCURRENT = 4
const LONG_POLL_SECONDS = 20

export interface LoopDeps {
  queue: RunQueue
  /** True for the one caller that may run the request (a redelivery is not). */
  claim: (request: RunRequest) => Promise<boolean>
  execute: (request: RunRequest) => Promise<void>
  stops: StopStore
  stopRun: (target: StopTarget) => Promise<void>
  idle: IdleStop
  /** The sandboxes waiting for their thread's next run. */
  kept?: { count: () => number; stop: () => Promise<void> }
  signal?: AbortSignal
  logger?: Logger
  maxConcurrent?: number
  stopPollMs?: number
  now?: () => number
  sleep?: (ms: number) => Promise<void>
}

async function safePollStops({ stops, stopRun, logger }: LoopDeps): Promise<void> {
  await pollStops(stops, stopRun).catch(error => logger?.error({ err: error }, 'stop poll failed'))
}

function requestKey(request: RunRequest): string {
  if ('build' in request) return `build:${request.id}`
  if ('personal' in request)
    return `personal-channel:${channelKey(request.teamId, request.personal.channelId)}`
  const { teamId = '', threadTs } = request
  const { channelId } = request.invocation ?? request.conversation
  return jobKey({ teamId, channelId, threadTs })
}

/** Runs one received request to completion, tracked in `running` and in the idle timer. */
function track(
  deps: LoopDeps,
  running: Set<Promise<void>>,
  byThread: Map<string, Promise<void>>,
  { request, receipt }: Received,
): void {
  const thread = requestKey(request)
  const previous = byThread.get(thread)
  deps.idle.begin()
  const settled = { done: undefined as Promise<void> | undefined }
  const task = (async () => {
    try {
      await previous
      if (await deps.claim(request)) await deps.execute(request)
      await deps.queue.delete(receipt)
    } catch (error) {
      deps.logger?.error({ err: error, requestId: request.id }, 'runner request failed')
    } finally {
      deps.idle.end()
      if (byThread.get(thread) === settled.done) byThread.delete(thread)
      if (settled.done) running.delete(settled.done)
    }
  })()
  settled.done = task
  byThread.set(thread, task)
  running.add(task)
}

/**
 * receive → claim → execute → delete. A request is deleted once it has run (or was already
 * claimed); a failure leaves it for redelivery. Every cycle also polls recorded stops and ticks
 * the idle timer, so the instance powers off only with no run active, nothing queued and no
 * sandbox kept.
 */
export async function runLoop(deps: LoopDeps): Promise<void> {
  const o = {
    max: MAX_CONCURRENT,
    stopPollMs: STOP_POLL_MS,
    now: Date.now,
    sleep: (ms: number) => new Promise<void>(r => setTimeout(r, ms)),
    ...definedOnly(deps),
  }
  const running = new Set<Promise<void>>()
  const byThread = new Map<string, Promise<void>>()
  let lastStopPoll = Number.NEGATIVE_INFINITY
  while (!deps.signal?.aborted && !deps.idle.hasFired) {
    if (o.now() - lastStopPoll >= o.stopPollMs) {
      lastStopPoll = o.now()
      await safePollStops(deps)
    }
    if (running.size >= o.max) {
      await o.sleep(1_000)
      continue
    }
    // Long poll only when idle: a busy runner must come back to poll stops.
    const wait = running.size > 0 ? 1 : LONG_POLL_SECONDS
    const batch = await deps.queue.receive(o.max - running.size, wait).catch(async error => {
      deps.logger?.error({ err: error }, 'queue receive failed')
      await o.sleep(5_000)
      return []
    })
    await startBatch(deps, running, byThread, batch)
  }
  await Promise.allSettled(running)
  await deps.kept?.stop()
}

async function startBatch(
  deps: LoopDeps,
  running: Set<Promise<void>>,
  byThread: Map<string, Promise<void>>,
  batch: Received[],
): Promise<void> {
  // A stop sent before a request must not reach that request's run.
  if (batch.length > 0) await safePollStops(deps)
  for (const received of batch) track(deps, running, byThread, received)
  deps.idle.tick(batch.length > 0 || !!deps.kept?.count())
}

function definedOnly(deps: LoopDeps) {
  const { maxConcurrent: max, stopPollMs, now, sleep } = deps
  return {
    ...(max !== undefined && { max }),
    ...(stopPollMs !== undefined && { stopPollMs }),
    ...(now && { now }),
    ...(sleep && { sleep }),
  }
}
