/** A read-model value, or a first-class "not available" (subsystem not built yet). */
export type Readable<T> = { available: true; value: T } | { available: false }

export const UNAVAILABLE: Readable<never> = { available: false }
