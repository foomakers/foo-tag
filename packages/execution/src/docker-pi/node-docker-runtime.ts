import { execFile, spawn } from 'node:child_process'
import type { ContainerInspect, DockerRuntime, RpcStdio } from './docker-lifecycle.js'

/** Runs `docker <args>`; resolves stdout, rejects on non-zero exit. */
export type DockerExec = (args: readonly string[]) => Promise<string>

const nodeDockerExec: DockerExec = args =>
  new Promise((resolve, reject) => {
    execFile('docker', [...args], { maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) =>
      error ? reject(new Error(String(stderr).trim() || error.message)) : resolve(String(stdout)),
    )
  })

/** Split a byte stream into records on LF only (CR stripped), per the pi RPC framing. */
export async function* splitLines(chunks: AsyncIterable<Buffer | string>): AsyncGenerator<string> {
  let rest = ''
  for await (const chunk of chunks) {
    rest += String(chunk)
    let i = rest.indexOf('\n')
    while (i >= 0) {
      yield rest.slice(0, i).replace(/\r$/, '')
      rest = rest.slice(i + 1)
      i = rest.indexOf('\n')
    }
  }
  if (rest !== '') yield rest.replace(/\r$/, '')
}

interface RawInspect {
  Config?: { User?: string; Env?: string[] }
  HostConfig?: {
    NetworkMode?: string
    ReadonlyRootfs?: boolean
    CapDrop?: string[] | null
    SecurityOpt?: string[] | null
    Memory?: number
    PidsLimit?: number | null
    NanoCpus?: number
    Binds?: string[] | null
  }
}

const or = <T>(value: T | null | undefined, fallback: T): T => value ?? fallback

/** Map `docker inspect` JSON onto the facts the self-test checks. */
export function parseInspect(json: string): ContainerInspect {
  const raw = or((JSON.parse(json) as RawInspect[])[0], {})
  const h = or(raw.HostConfig, {})
  return {
    networkMode: or(h.NetworkMode, ''),
    readonlyRootfs: h.ReadonlyRootfs === true,
    capDrop: or(h.CapDrop, []),
    securityOpt: or(h.SecurityOpt, []),
    user: or(raw.Config?.User, ''),
    memoryBytes: or(h.Memory, 0),
    pidsLimit: or(h.PidsLimit, 0),
    nanoCpus: or(h.NanoCpus, 0),
    binds: or(h.Binds, []),
    env: or(raw.Config?.Env, []),
  }
}

/** Default `DockerRuntime` over the host `docker` CLI. */
export class NodeDockerRuntime implements DockerRuntime {
  constructor(private readonly exec: DockerExec = nodeDockerExec) {}

  async ping(): Promise<void> {
    await this.exec(['version', '--format', '{{.Server.Version}}'])
  }

  async create(args: readonly string[]): Promise<string> {
    return (await this.exec(args)).trim()
  }

  async inspect(id: string): Promise<ContainerInspect> {
    return parseInspect(await this.exec(['inspect', id]))
  }

  async attach(id: string): Promise<RpcStdio> {
    const child = spawn('docker', ['start', '--attach', '--interactive', id], {
      stdio: ['pipe', 'pipe', 'ignore'],
    })
    child.stdin.on('error', () => undefined)
    return {
      write: line => void child.stdin.write(line + '\n'),
      lines: splitLines(child.stdout),
      close: () => {
        child.stdin.end()
        child.kill()
      },
    }
  }

  async remove(id: string): Promise<void> {
    try {
      await this.exec(['rm', '--force', id])
    } catch (error) {
      if (!(error instanceof Error && error.message.endsWith(`No such container: ${id}`)))
        throw error
    }
  }
}
