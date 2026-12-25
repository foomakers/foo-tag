import type { SecretStore } from '../storage/secrets.js'

/** The secrets port in memory; `failing` makes every call reject, as an unreachable service. */
export class InMemorySecrets implements SecretStore {
  failing = false
  readonly names: string[] = []
  private readonly values = new Map<string, string>()

  async put(name: string, value: string): Promise<string> {
    this.assertUp()
    this.names.push(name)
    const ref = `${name}:${this.names.filter(n => n === name).length}`
    this.values.set(ref, value)
    return ref
  }

  async get(ref: string): Promise<string | undefined> {
    this.assertUp()
    return this.values.get(ref)
  }

  async delete(ref: string): Promise<void> {
    this.assertUp()
    this.values.delete(ref)
  }

  private assertUp(): void {
    if (this.failing) throw new Error('secrets unavailable')
  }
}
