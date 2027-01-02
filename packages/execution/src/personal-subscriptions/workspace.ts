import { PersonalRunCleanupError } from './workspace-teardown.js'
import type { ContainerSpec, DockerLifecycle, RpcStdio } from '../docker-pi/docker-lifecycle.js'

type WorkspaceOptions = Omit<
  Extract<ContainerSpec, { purpose: 'personal-workspace' }>,
  'purpose' | 'sockets'
>

async function cleanupWorkspace(stop: () => Promise<void>, stdio: RpcStdio) {
  let uncertain = false
  try {
    await stop()
  } catch {
    uncertain = true
  }
  try {
    stdio.close()
  } catch {
    uncertain = true
  }
  if (uncertain) throw new PersonalRunCleanupError()
}

/** The broker receives a verified, workspace-only channel and never receives provider material here. */
export async function runPersonalWorkspace(
  lifecycle: DockerLifecycle,
  workspace: WorkspaceOptions,
  signal: AbortSignal,
  broker: (workspace: RpcStdio, signal: AbortSignal) => Promise<boolean>,
): Promise<boolean> {
  if (signal.aborted) return false
  try {
    const { id, stdio } = await lifecycle.start({
      ...workspace,
      purpose: 'personal-workspace',
      sockets: [],
    })
    let teardown: Promise<void> | undefined
    const stop = () => {
      teardown ??= lifecycle.stop(id)
      return teardown
    }
    const abort = () => {
      void stop().catch(() => undefined)
    }
    signal.addEventListener('abort', abort, { once: true })
    let completed = false
    try {
      completed = !signal.aborted && (await broker(stdio, signal))
    } finally {
      signal.removeEventListener('abort', abort)
      await cleanupWorkspace(stop, stdio)
    }
    return completed && !signal.aborted
  } catch (error) {
    if (error instanceof PersonalRunCleanupError) throw error
    // Docker and broker errors may contain private host details.
    return false
  }
}
