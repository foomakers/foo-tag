import { lookup } from 'node:dns/promises'
import { chmod, lstat } from 'node:fs/promises'
import { connect, isIP } from 'node:net'
import { join } from 'node:path'
import { decideEgress } from '../egress-proxy/policy.js'
import { listenEgressSocket, type EgressTarget } from '../egress-proxy/server.js'
import type { PersonalRunOwner } from './workspace-broker.js'

export type ApprovedProviderHosts = Readonly<
  Partial<Record<PersonalRunOwner['provider'], readonly string[]>>
>

function exactHost(host: string) {
  return (
    host === host.toLowerCase() &&
    host.length <= 253 &&
    !isIP(host) &&
    /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(host)
  )
}

/** The deployment supplies reviewed exact hostnames. Never accept arbitrary user domains, wildcards or direct IPs. */
export async function admittedNativeProviderAddress(
  hosts: readonly string[],
  target: EgressTarget,
  resolve: (name: string) => Promise<string[]>,
) {
  if (target.port !== 443 || !exactHost(target.host) || !hosts.includes(target.host))
    return undefined
  const decision = await decideEgress({ level: 'allowlist', domains: [...hosts] }, target, resolve)
  return 'address' in decision ? decision.address : undefined
}

/** Host-side provider-only TCP CONNECT proxy. No built-in provider allowlist or activation switch. */
export function nativeProviderEgress(approved: ApprovedProviderHosts) {
  const hosts = Object.freeze(
    Object.fromEntries(
      Object.entries(approved).map(([provider, values]) => {
        if (
          (provider !== 'codex' && provider !== 'claude-code') ||
          !values?.length ||
          !values.every(exactHost)
        )
          throw Error('Private provider egress hostname refused')
        return [provider, Object.freeze([...values])]
      }),
    ),
  ) as ApprovedProviderHosts
  return async (owner: PersonalRunOwner, home: string, signal: AbortSignal) => {
    const allowed = hosts[owner.provider]
    if (signal.aborted || !allowed?.length) throw Error('Private provider egress unavailable')
    const directory = await lstat(home)
    if (
      !directory.isDirectory() ||
      directory.uid !== process.getuid?.() ||
      (directory.mode & 0o077) !== 0
    )
      throw Error('Private egress home refused')
    const path = join(home, 'provider-egress.sock')
    const resolve = async (name: string) =>
      (await lookup(name, { all: true })).map(value => value.address)
    const close = await listenEgressSocket(path, {
      admit: target => admittedNativeProviderAddress(allowed, target, resolve),
      dial: (address, port) => connect({ host: address, port }),
    })
    try {
      await chmod(path, 0o600)
      if (signal.aborted) throw Error('Private egress cancelled')
    } catch {
      await close()
      throw Error('Private provider egress refused')
    }
    let closing: Promise<void> | undefined
    return () => (closing ??= close())
  }
}
