import { describe, it, expect } from 'vitest'
import { worstCase, withinLimits } from './arithmetic.js'

const tariff = { inputMicroPerToken: 3, outputMicroPerToken: 15 }
const zero = { run: 0, job: 0, day: 0 }

describe('worstCase', () => {
  it('is (prompt + max output) × tariff in integer micro-dollars', () => {
    expect(worstCase(tariff, 1000, 200)).toBe(1000 * 3 + 200 * 15)
  })
  it('fails closed on an unknown tariff', () => {
    expect(worstCase(undefined, 1, 1)).toBeUndefined()
  })
  it('fails closed on non-integer or unsafe token counts', () => {
    expect(worstCase(tariff, 1.5, 1)).toBeUndefined()
    expect(worstCase(tariff, Number.MAX_SAFE_INTEGER, 1)).toBeUndefined()
    expect(worstCase(tariff, -1, 1)).toBeUndefined()
  })
})

describe('withinLimits', () => {
  it('allows a worst-case exactly equal to the remaining limit', () => {
    expect(withinLimits(70, { ...zero, run: 30 }, { run: 100 })).toEqual({ ok: true })
  })
  it('blocks one micro-dollar over', () => {
    expect(withinLimits(71, { ...zero, run: 30 }, { run: 100 })).toEqual({
      ok: false,
      binding: 'run',
    })
  })
  it('the most restrictive limit binds', () => {
    const totals = { run: 0, job: 50, day: 10 }
    expect(withinLimits(100, totals, { run: 90, job: 120, day: 105 })).toEqual({
      ok: false,
      binding: 'job',
    })
  })
  it('each of run/job/day is enforced independently', () => {
    expect(withinLimits(10, { ...zero, day: 95 }, { run: 100, job: 100, day: 100 })).toEqual({
      ok: false,
      binding: 'day',
    })
  })
  it('an unset limit does not bind', () => {
    expect(withinLimits(10 ** 9, zero, {})).toEqual({ ok: true })
  })
  it('an unknown tariff is over budget', () => {
    expect(withinLimits(undefined, zero, { run: 100 })).toEqual({ ok: false, binding: 'tariff' })
  })
})
