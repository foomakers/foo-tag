export interface DrainMarker {
  isSet(): Promise<boolean>
  set(): Promise<void>
  clear(): Promise<void>
}

export class InMemoryDrainMarker implements DrainMarker {
  private on = false
  async isSet(): Promise<boolean> {
    return this.on
  }
  async set(): Promise<void> {
    this.on = true
  }
  async clear(): Promise<void> {
    this.on = false
  }
}
