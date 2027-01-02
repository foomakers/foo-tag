import { realpath, lstat, readFile } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import type { BigIntStats } from 'node:fs'

function contains(parent: string, child: string) {
  const rel = relative(parent, child)
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep))
}
export function overlaps(a: string, b: string) {
  return contains(a, b) || contains(b, a)
}
interface Mount {
  readonly device: string
  readonly root: string
  readonly path: string
}
const unescapeMount = (value: string) =>
  value.replace(/\\([0-7]{3})/g, (_, digits: string) => String.fromCharCode(parseInt(digits, 8)))
/** The Linux kernel's filesystem-relative path detects bind aliases even when inodes differ. */
export function physicalDirectory(path: string, mountinfo: string) {
  const mounts = mountinfo
    .trim()
    .split('\n')
    .map(line => {
      const parts = line.split(' ')
      if (!parts[2] || !parts[3] || !parts[4]) throw Error('Shared mount inventory refused')
      return { device: parts[2], root: unescapeMount(parts[3]), path: unescapeMount(parts[4]) }
    })
  // A child mount inside a workspace/custody directory can point into another channel.
  if (mounts.some(mount => mount.path !== path && contains(path, mount.path)))
    throw Error('Shared directory mount overlap')
  const candidates: Mount[] = mounts
    .filter(mount => contains(mount.path, path))
    .sort((a, b) => b.path.length - a.path.length)
  const mount = candidates[0]
  if (!mount || candidates[1]?.path === mount.path) throw Error('Shared mount inventory refused')
  return { device: mount.device, path: resolve(mount.root, relative(mount.path, path)) }
}
export interface DirectoryBinding {
  readonly path: string
  readonly dev: bigint
  readonly ino: bigint
  readonly physical?: { device: string; path: string }
}
function privateDirectory(stat: BigIntStats) {
  return stat.uid === BigInt(process.getuid?.() ?? -1) && !(stat.mode & 0o077n)
}
export async function canonicalDirectory(
  path: string,
  privateOwned = false,
): Promise<DirectoryBinding> {
  const stat = await lstat(path, { bigint: true })
  if (
    !isAbsolute(path) ||
    (await realpath(path)) !== path ||
    !stat.isDirectory() ||
    (privateOwned && !privateDirectory(stat))
  )
    throw Error('Shared provider custody unavailable')
  const identity = { path, dev: stat.dev, ino: stat.ino }
  return process.platform === 'linux'
    ? {
        ...identity,
        physical: physicalDirectory(path, await readFile('/proc/self/mountinfo', 'utf8')),
      }
    : identity
}
export function bindingsOverlap(a: DirectoryBinding, b: DirectoryBinding) {
  return (
    overlaps(a.path, b.path) ||
    (a.dev === b.dev && a.ino === b.ino) ||
    (!!a.physical &&
      !!b.physical &&
      a.physical.device === b.physical.device &&
      overlaps(a.physical.path, b.physical.path))
  )
}
export function sameBinding(a: DirectoryBinding, b: DirectoryBinding) {
  return (
    a.path === b.path &&
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.physical?.device === b.physical?.device &&
    a.physical?.path === b.physical?.path
  )
}
