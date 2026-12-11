import { randomBytes } from 'node:crypto'

export interface Generation {
  readonly job: string
  readonly run: string
  readonly generation: number
}

export function issueCapability(
  { job, run, generation }: Generation,
  expiry: number,
  token = randomBytes(32).toString('hex'),
) {
  let active = true
  return {
    token,
    validate(candidate: unknown, current: Generation, now: number): boolean {
      return (
        active &&
        candidate === token &&
        now < expiry &&
        current.job === job &&
        current.run === run &&
        current.generation === generation
      )
    },
    revoke(): void {
      active = false
    },
  }
}
