import { execFile, spawn } from 'node:child_process'
import { lstatSync, realpathSync } from 'node:fs'
import { lstat, realpath } from 'node:fs/promises'
import {
  NodeDockerRuntime,
  type DockerAttach,
  type DockerExec,
} from '../docker-pi/node-docker-runtime.js'
import { DockerLifecycle } from '../docker-pi/docker-lifecycle.js'

const binary = '/usr/bin/docker'
const daemon = ['--host', 'unix:///var/run/docker.sock']
const env = {
  PATH: '/usr/local/bin:/usr/bin:/bin',
  HOME: '/nonexistent',
  DOCKER_CONFIG: '/nonexistent',
}
async function trustedDocker() {
  const info = await lstat(binary)
  if (!info.isFile() || info.uid !== 0 || info.mode & 0o022 || (await realpath(binary)) !== binary)
    throw Error('Member Docker unavailable')
}
const exec: DockerExec = async (args, input) => {
  await trustedDocker()
  return new Promise((resolve, reject) => {
    const child = execFile(
      binary,
      [...daemon, ...args],
      { env, timeout: 30_000, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) =>
        error
          ? reject(Error(String(stderr).trim() || 'Member Docker failed'))
          : resolve(String(stdout)),
    )
    if (input !== undefined) child.stdin?.on('error', reject).end(input)
  })
}
// The root-owned binary is verified at construction and before every synchronous attach sequence;
// no ambient Docker host, context, PATH executable or credentials participate in either path.
const attach: DockerAttach = args => {
  const info = lstatSync(binary)
  if (!info.isFile() || info.uid !== 0 || info.mode & 0o022 || realpathSync(binary) !== binary)
    throw Error('Member Docker unavailable')
  return spawn(binary, [...daemon, ...args], { env, stdio: ['pipe', 'pipe', 'ignore'] })
}

export async function memberLocalDockerLifecycle(policyCanary: string) {
  await trustedDocker()
  return new DockerLifecycle(new NodeDockerRuntime(exec, policyCanary, attach))
}
