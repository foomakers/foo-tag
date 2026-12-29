import { describe, expect, it } from 'vitest'
import {
  blockPeriod,
  capAlertDue,
  monthCapReason,
  monthKey,
  nextMonthStart,
  providerMonthKey,
  withinLimits,
} from './budget-arithmetic.js'

const zero = { run: 0, job: 0, day: 0 }
/** 31 Dec 23:59:59 and 1 Jan 00:00:00 in Rome (CET, UTC+1). */
const lastOfDecember = new Date('2026-12-31T22:59:59Z')
const firstOfJanuary = new Date('2026-12-31T23:00:00Z')

describe('provider month', () => {
  it('follows the Europe/Rome calendar, not UTC', () => {
    expect([lastOfDecember, firstOfJanuary].map(monthKey)).toEqual(['2026-12', '2027-01'])
    // Summer time: UTC+2.
    expect(monthKey(new Date('2026-06-30T21:59:59Z'))).toBe('2026-06')
    expect(monthKey(new Date('2026-06-30T22:00:00Z'))).toBe('2026-07')
  })

  it('keys the ledger by month and provider', () => {
    expect(providerMonthKey('openai', lastOfDecember)).toBe('2026-12:openai')
  })

  it('resets on the first day of the next Rome month', () => {
    expect(nextMonthStart(new Date('2026-03-10T10:00:00Z'))).toBe('2026-04-01')
    expect(nextMonthStart(lastOfDecember)).toBe('2027-01-01')
    expect(nextMonthStart(firstOfJanuary)).toBe('2027-02-01')
  })

  it('names the provider and the reset date in the refusal reason', () => {
    expect(monthCapReason('anthropic', lastOfDecember)).toBe(
      'monthly cap for provider anthropic would be exceeded, resets on 2027-01-01 (Europe/Rome)',
    )
  })
})

describe('withinLimits with a provider cap', () => {
  it('allows a request that exactly reaches the cap, refuses one micro-dollar over', () => {
    expect(withinLimits(20, zero, {}, { spent: 80, cap: 100 })).toEqual({ ok: true })
    expect(withinLimits(21, zero, {}, { spent: 80, cap: 100 })).toEqual({
      ok: false,
      binding: 'month',
    })
  })

  it('does not bind without a cap', () => {
    expect(withinLimits(10 ** 9, zero, {}, { spent: 10 ** 9, cap: undefined })).toEqual({
      ok: true,
    })
  })

  it('still applies run, job and day limits under the cap', () => {
    expect(withinLimits(11, zero, { day: 10 }, { spent: 0, cap: 100 })).toEqual({
      ok: false,
      binding: 'day',
    })
  })

  it('binds an exceeded cap before a tighter limit', () => {
    expect(withinLimits(11, zero, { day: 0 }, { spent: 90, cap: 100 })).toEqual({
      ok: false,
      binding: 'month',
    })
  })

  it('keeps an unknown tariff refused', () => {
    expect(withinLimits(undefined, zero, {}, { spent: 0, cap: 100 })).toEqual({
      ok: false,
      binding: 'tariff',
    })
  })
})

describe('capAlertDue', () => {
  it.each([
    [79, 100, false],
    [80, 100, true],
    [120, 100, true],
    [2, 3, false],
    [3, 3, true],
  ])('%i of %i => %s', (spent, cap, due) => {
    expect(capAlertDue(spent, cap)).toBe(due)
  })
})

describe('blockPeriod', () => {
  it('is the month for month blocks and the day for every other block', () => {
    expect(blockPeriod('month:2026-12:anthropic', '2026-12-05')).toBe('2026-12')
    expect(blockPeriod('day:2026-12-05', '2026-12-05')).toBe('2026-12-05')
    expect(blockPeriod('run:month:x', '2026-12-05')).toBe('2026-12-05')
  })
})
