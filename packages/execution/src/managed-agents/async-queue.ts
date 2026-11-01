/**
 * A single-producer async queue exposed as an `AsyncIterable`. The producer
 * `push`es values and `end`s the stream; a consumer drains them with `for await`
 * in arrival order. Buffered values are delivered before the stream completes, so
 * a consumer that starts iterating late still sees every value (used by the
 * provider's event pump).
 */
export class AsyncQueue<T> implements AsyncIterable<T> {
  private readonly buffer: T[] = []
  private readonly waiting: Array<(result: IteratorResult<T, void>) => void> = []
  private closed = false

  push(value: T): void {
    if (this.closed) return
    const resolve = this.waiting.shift()
    if (resolve !== undefined) resolve({ value, done: false })
    else this.buffer.push(value)
  }

  end(): void {
    if (this.closed) return
    this.closed = true
    let resolve = this.waiting.shift()
    while (resolve !== undefined) {
      resolve({ value: undefined, done: true })
      resolve = this.waiting.shift()
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<T, void> {
    return {
      next: (): Promise<IteratorResult<T, void>> => {
        const buffered = this.buffer.shift()
        if (buffered !== undefined) return Promise.resolve({ value: buffered, done: false })
        if (this.closed) return Promise.resolve({ value: undefined, done: true })
        return new Promise(resolve => this.waiting.push(resolve))
      },
    }
  }
}
