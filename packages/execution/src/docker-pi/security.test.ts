import { describe, it, expect } from 'vitest'
import { FakeDockerRuntime } from '../test-utils/index.js'
import { DockerLifecycle } from './docker-lifecycle.js'
import { DockerPiSandboxProvider } from './provider.js'

describe('docker-pi: no key / socket reaches the container', () => {
  const sockets = [
    { hostPath: '/run/cred.sock', containerPath: '/run/cred.sock' },
    { hostPath: '/run/model.sock', containerPath: '/run/model.sock' },
  ]

  async function start() {
    process.env['ANTHROPIC_API_KEY'] = 'sk-should-not-leak'
    const runtime = new FakeDockerRuntime()
    const provider = new DockerPiSandboxProvider({
      lifecycle: new DockerLifecycle(runtime),
      resolveMount: async () => ({ commit: 'c', skills: [] }),
      prepareWorkspace: async () => '/data/job',
      image: 'img',
      sockets,
    })
    await provider.startJob({ channelId: 'C', repo: 'o/r', prompt: 'go' })
    delete process.env['ANTHROPIC_API_KEY']
    return runtime.created[0]!.args
  }

  it('passes no credential via env and never forwards the host environment', async () => {
    const args = await start()
    const env = args.flatMap((a, i) => (a === '--env' ? [args[i + 1]!] : []))
    expect(env).toEqual(['HOME=/tmp'])
    expect(args.join(' ')).not.toMatch(/sk-should-not-leak|KEY|TOKEN|SECRET/)
  })

  it('mounts only the workspace and the two proxy sockets — never the Docker socket', async () => {
    const args = await start()
    const vols = args.flatMap((a, i) => (a === '--mount' ? [args[i + 1]!] : []))
    expect(vols).toEqual([
      'type=bind,src=/data/job,dst=/workspace,bind-recursive=disabled',
      'type=bind,src=/run/cred.sock,dst=/run/cred.sock,readonly',
      'type=bind,src=/run/model.sock,dst=/run/model.sock,readonly',
    ])
    expect(args.join(' ')).not.toContain('docker.sock')
    expect(args).not.toContain('--privileged')
  })

  it('has no network at all, so the sockets are the only way out', async () => {
    const args = await start()
    expect(args[args.indexOf('--network') + 1]).toBe('none')
  })
})
