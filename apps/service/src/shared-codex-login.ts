import { once } from 'node:events'
import { createInterface } from 'node:readline'
import type { Readable, Writable } from 'node:stream'
import { codexHostId, codexLoopbackSignIn, type CodexRegistration } from '@learnn/execution'

interface LoginOptions {
  readonly hostId: string
  readonly openBrowser: (url: URL) => Promise<void>
  readonly fetch: typeof fetch
  readonly signal: AbortSignal
}

interface TransferChannel {
  readonly input: Readable
  readonly output: Writable
  readonly accepted: Promise<boolean>
}

/** Register locally and retain only account metadata for subsequent private, fresh sign-ins. */
export async function registerSharedCodex(options: LoginOptions) {
  const grant = await codexLoopbackSignIn(options)
  if (!grant) throw Error('ChatGPT sign-in refused')
  if ((await grant.disconnect()) !== 'revoked') throw Error('ChatGPT sign-in cleanup unconfirmed')
  return grant.registration
}

/** OAuth and browser callback run locally. Only the protected SSH channel carries credentials. */
export async function authorizeSharedCodex(
  channel: TransferChannel,
  options: LoginOptions & { readonly returning: CodexRegistration },
) {
  const input = createInterface({ input: channel.input, crlfDelay: Infinity })
  try {
    const [line] = await Promise.race([
      once(input, 'line', { signal: options.signal }),
      channel.accepted.then(() => []),
    ])
    const [nonce, vmHostId, extra] = String(line).split(' ')
    if (
      !nonce ||
      !/^[A-Za-z0-9_-]{43}$/.test(nonce) ||
      !codexHostId(vmHostId) ||
      !codexHostId(options.hostId) ||
      options.hostId.toLowerCase() === vmHostId.toLowerCase() ||
      extra !== undefined
    )
      throw Error('Private ChatGPT sign-in refused')
    const grant = await codexLoopbackSignIn({ ...options, nonce })
    if (!grant) return false
    const transferred = await grant
      .transfer(async payload => {
        if (options.signal.aborted) return false
        channel.output.end(payload)
        return channel.accepted
      })
      .catch(() => false)
    if (!transferred && (await grant.disconnect()) !== 'revoked')
      throw Error('ChatGPT sign-in cleanup unconfirmed')
    return transferred
  } finally {
    input.close()
    channel.output.end()
  }
}
