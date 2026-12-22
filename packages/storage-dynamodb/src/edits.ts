/** Compare timestamp seconds and fractional digits separately, preserving all precision. */
export function newerEdit(previous: string | undefined, incoming?: string): boolean {
  if (incoming === undefined) return previous === undefined
  if (!/^\d+(?:\.\d+)?$/.test(incoming)) return false
  if (previous === undefined) return true
  const [a = '0', fraction = ''] = incoming.split('.')
  const [b = '0', prior = ''] = previous.split('.')
  if (BigInt(a) !== BigInt(b)) return BigInt(a) > BigInt(b)
  return fraction.padEnd(prior.length, '0') > prior.padEnd(fraction.length, '0')
}
