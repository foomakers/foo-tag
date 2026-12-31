import type { ContainerSpec, DockerLifecycle, RpcStdio } from '../docker-pi/docker-lifecycle.js'

type WorkspaceOptions = Omit<
  Extract<ContainerSpec, { purpose: 'personal-workspace' }>,
  'purpose' | 'sockets'
>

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
    signal.addEventListener('abort', stop, { once: true })
    try {
      return !signal.aborted && (await broker(stdio, signal)) && !signal.aborted
    } finally {
      signal.removeEventListener('abort', stop)
      await stop()
      stdio.close()
    }
  } catch {
    // Docker and broker errors may contain private host details.
    return false
  }
}
