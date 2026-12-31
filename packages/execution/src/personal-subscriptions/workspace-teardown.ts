/** Local provider/workspace teardown could not be proven; never turn this into an ordinary run failure. */
export class PersonalRunCleanupError extends Error {
  constructor() {
    super('Personal run cleanup unconfirmed')
    this.name = 'PersonalRunCleanupError'
  }
}

/** Keeps provider custody cleanup independent of an unbounded Docker removal retry. */
export class PersonalRunCleanup {
  private provider?: Promise<boolean>
  private workspacePending = false
  private uncertain = false

  trackProvider(work: Promise<boolean>): Promise<boolean> {
    const tracked = work.catch(() => {
      this.uncertain = true
      throw new PersonalRunCleanupError()
    })
    this.provider = tracked.then(
      () => true,
      () => false,
    )
    return tracked
  }

  trackWorkspace(work: Promise<boolean>): Promise<boolean> {
    this.workspacePending = true
    return work
      .catch(() => {
        this.uncertain = true
        return false
      })
      .finally(() => {
        this.workspacePending = false
      })
  }

  async waitProvider(): Promise<void> {
    if (!this.provider) return
    const done = await new Promise<boolean>(resolve => {
      const timer = setTimeout(() => resolve(false), 5000)
      void this.provider?.then(value => {
        clearTimeout(timer)
        resolve(value)
      })
    })
    if (!done) this.uncertain = true
  }

  get confirmed(): boolean {
    return !this.uncertain && !this.workspacePending
  }
}
