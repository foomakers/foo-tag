import { createHash } from 'node:crypto'

const canonical = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(canonical)
    : value !== null && typeof value === 'object'
      ? Object.fromEntries(
          Object.entries(value)
            .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
            .map(([k, v]) => [k, canonical(v)]),
        )
      : value

/** Same call (channel, thread, Connector, tool, input) ⇒ same key, whatever the key order of the input. */
export function callKey(
  call: { channelId: string; threadTs: string; connector: string; tool: string },
  input: unknown,
): string {
  const { channelId, threadTs, connector, tool } = call
  const json = JSON.stringify(canonical([channelId, threadTs, connector, tool, input]))
  return createHash('sha256').update(json).digest('hex')
}
