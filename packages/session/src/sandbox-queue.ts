/** One shared queue for the service (PRD §8). Transfer a freed slot to the oldest waiter. */
export class SandboxQueue {
  private available = 4
  private readonly waiting: (() => void)[] = []

  async run(work: () => Promise<void>): Promise<void> {
    if (this.available) this.available--
    else await new Promise<void>(resolve => this.waiting.push(resolve))
    try {
      await work()
    } finally {
      const next = this.waiting.shift()
      if (next) next()
      else this.available++
    }
  }
}
