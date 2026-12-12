// lib/dtr/hours.test.ts
import { describe, it, expect } from 'vitest'
import { dtrEntryHours, isNonWorkingStatus, NON_WORKING_DTR_STATUSES } from './hours'

const row = (o: Partial<Parameters<typeof dtrEntryHours>[0]>) => ({
  status: 'present',
  hours_rendered: null,
  hours_worked: null,
  ...o,
})

describe('dtrEntryHours', () => {
  it('counts hours_rendered for a present cell', () => {
    expect(dtrEntryHours(row({ hours_rendered: 12, hours_worked: 12 }))).toBe(12)
  })

  it('falls back to hours_worked when hours_rendered is null', () => {
    expect(dtrEntryHours(row({ hours_rendered: null, hours_worked: 8 }))).toBe(8)
  })

  it('prefers hours_rendered over hours_worked when they disagree', () => {
    // The two columns intentionally differ — hours_worked is raw clock time,
    // hours_rendered is the credited value the mismatch flag compares against.
    expect(dtrEntryHours(row({ hours_rendered: 10, hours_worked: 12 }))).toBe(10)
  })

  // The regression this module exists for. Ayala East Gallery, 2026-08-05:
  // a supervisor flipped a Present cell to Day-off; `hours_rendered` was
  // cleared but `hours_worked` kept 12, so the row total read 72 for five
  // 12-hour shifts and the detachment total read 3036 instead of 3024.
  it('returns 0 for a day-off that kept a stale hours_worked', () => {
    expect(dtrEntryHours(row({ status: 'day_off', hours_rendered: null, hours_worked: 12 }))).toBe(0)
  })

  it('returns 0 for absent / leave even when hours are present', () => {
    expect(dtrEntryHours(row({ status: 'absent', hours_rendered: 12, hours_worked: 12 }))).toBe(0)
    expect(dtrEntryHours(row({ status: 'leave', hours_rendered: 12, hours_worked: 12 }))).toBe(0)
  })

  it('bills an unrecognised status rather than silently zeroing it', () => {
    // The safe direction: a status this module has not been taught about
    // shows up as billed hours somebody can query, not as a silent 0.
    // `holiday` used to be exercised here — it was the one CHECK status left
    // out of the non-working set, on the grounds that a holiday row carrying
    // hours meant the guard worked it. It was retired in 20260907220000
    // because the streak rule counted that very same row as REST.
    expect(dtrEntryHours(row({ status: 'in_transit', hours_rendered: 12, hours_worked: 12 }))).toBe(12)
  })

  it('returns 0 when both hour columns are null', () => {
    expect(dtrEntryHours(row({ status: 'present' }))).toBe(0)
  })

  it('coerces a numeric-as-string without string-concatenating', () => {
    expect(dtrEntryHours(row({ hours_rendered: '12.00' }))).toBe(12)
    const total = [row({ hours_rendered: '12.00' }), row({ hours_rendered: '8.50' })]
      .reduce((acc, e) => acc + dtrEntryHours(e), 0)
    expect(total).toBe(20.5)
  })

  it('a full week of five shifts plus a day-off totals 60, not 72', () => {
    const week = [
      row({ hours_rendered: 12, hours_worked: 12 }),
      row({ hours_rendered: 12, hours_worked: 12 }),
      row({ hours_rendered: 12, hours_worked: 12 }),
      row({ hours_rendered: 12, hours_worked: 12 }),
      row({ status: 'day_off', hours_rendered: null, hours_worked: 12 }),
      row({ hours_rendered: 12, hours_worked: 12 }),
    ]
    expect(week.reduce((acc, e) => acc + dtrEntryHours(e), 0)).toBe(60)
  })
})

describe('isNonWorkingStatus', () => {
  it('classifies the no-duty statuses', () => {
    expect(isNonWorkingStatus('day_off')).toBe(true)
    expect(isNonWorkingStatus('absent')).toBe(true)
    expect(isNonWorkingStatus('leave')).toBe(true)
  })

  it('leaves present billable', () => {
    expect(isNonWorkingStatus('present')).toBe(false)
  })

  it('treats a null / unknown status as billable rather than silently zeroing', () => {
    expect(isNonWorkingStatus(null)).toBe(false)
    expect(isNonWorkingStatus(undefined)).toBe(false)
  })

  it('stays in sync with the DB CHECK constraint vocabulary', () => {
    // dtr_entries_status_check: present | absent | day_off | leave.
    // Asserted as an exact partition, not just containment: the non-working
    // set plus `present` must BE the vocabulary. Containment alone would have
    // let `holiday` sit outside both halves for as long as it did — billable
    // to this module while the streak rule read it as rest.
    const vocabulary = new Set(['present', 'absent', 'day_off', 'leave'])
    expect(new Set([...NON_WORKING_DTR_STATUSES, 'present'])).toEqual(vocabulary)
  })

  it('no longer recognises the retired holiday status', () => {
    // Retired in 20260907220000. If it ever comes back it must be classified
    // deliberately in one half or the other, not left straddling both.
    expect(NON_WORKING_DTR_STATUSES.has('holiday')).toBe(false)
    expect(isNonWorkingStatus('holiday')).toBe(false)
  })
})
