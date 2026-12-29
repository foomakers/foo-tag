import { execFile } from 'node:child_process'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { onTestFinished } from 'vitest'

// The pinned pi (root devDependency), outside Docker.
const cli = fileURLToPath(
  new URL(
    '../../../../../node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js',
    import.meta.url,
  ),
)

/** A temporary directory with the pinned `pi` on the PATH and an empty home. */
export async function piHost() {
  const root = await mkdtemp(join(tmpdir(), 'rp-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const [home, bin] = [join(root, 'home'), join(root, 'bin')]
  await Promise.all([mkdir(home), mkdir(bin)])
  await writeFile(join(bin, 'pi'), `#!/bin/sh\nexec "${process.execPath}" "${cli}" "$@"\n`)
  await chmod(join(bin, 'pi'), 0o755)
  const env = { HOME: home, PATH: `${bin}:${process.env['PATH']}`, PI_OFFLINE: '1' }
  return { root, home, env }
}

/** Runs pi until its turn settles; the records of its stdout. */
export function runPi(args: string[], env: Record<string, string>, cwd: string) {
  return new Promise<string>((resolve, reject) => {
    let out = ''
    const child = execFile(process.execPath, args, { env, cwd, timeout: 40_000 }, error =>
      out.includes('"agent_settled"') ? resolve(out) : reject(error ?? new Error(out)),
    )
    child.stdout?.on('data', chunk => {
      out += chunk
      if (out.includes('"agent_settled"')) child.stdin?.end()
    })
    child.stdin?.write(JSON.stringify({ type: 'prompt', message: 'Go.' }) + '\n')
  })
}
