import { describe, it, expect } from 'vitest'
import type { IdofEntry } from '@/types/master-lists'
import { distinctIdofHours, deriveIdofShiftRows } from '../idof-basis'
import { countLedgerForStore } from '@/app/dashboard/admin/master-lists/stores/duty-utils'

const REF = '2026-07-01' // Wednesday

interface IdofOpts {
  count?: number
  shift?: 'ds' | 'ns'
  hours?: number
  request_type?: 'increase' | 'decrease'
  post_type?: 'permanent' | 'temporary'
  start_date?: string
  end_date?: string | null
}

function idof(opts: IdofOpts): IdofEntry {
  const c = opts.count ?? 1
  const isDs = (opts.shift ?? 'ds') === 'ds'
  const dow = (p: string) => ({
    [`sun_${p}_count`]: c, [`mon_${p}_count`]: c, [`tue_${p}_count`]: c, [`wed_${p}_count`]: c,
    [`thu_${p}_count`]: c, [`fri_${p}_count`]: c, [`sat_${p}_count`]: c,
  })
  const zero = (p: string) => ({
    [`sun_${p}_count`]: 0, [`mon_${p}_count`]: 0, [`tue_${p}_count`]: 0, [`wed_${p}_count`]: 0,
    [`thu_${p}_count`]: 0, [`fri_${p}_count`]: 0, [`sat_${p}_count`]: 0,
  })
  return {
    request_type: opts.request_type ?? 'increase',
    post_type: opts.post_type ?? 'permanent',
    start_date: opts.start_date ?? '2020-01-01',
    end_date: opts.end_date ?? null,
    hours_per_day: opts.hours ?? 12,
    ...(isDs ? dow('ds') : zero('ds')),
    ...(isDs ? zero('ns') : dow('ns')),
  } as unknown as IdofEntry
}

const DET = { id: 'det-1', name: 'PS Test Store', city: 'Makati' }

describe('distinctIdofHours (relocated from manpower-rollup)', () => {
  it('returns distinct permanent-increase rates for the shift, sorted ascending', () => {
    const rates = distinctIdofHours([idof({ hours: 12 }), idof({ hours: 10 }), idof({ hours: 12 })], 'day', REF)
    expect(rates).toEqual([10, 12])
  })

  it('ignores decrease rows, temporary posts, and out-of-range dates', () => {
    expect(distinctIdofHours([idof({ request_type: 'decrease', hours: 8 })], 'day', REF)).toEqual([])
    expect(distinctIdofHours([idof({ post_type: 'temporary', hours: 8 })], 'day', REF)).toEqual([])
    expect(distinctIdofHours([idof({ hours: 8, start_date: '2027-01-01' })], 'day', REF)).toEqual([])
    expect(distinctIdofHours([idof({ hours: 8, end_date: '2026-01-01' })], 'day', REF)).toEqual([])
  })

  it('only reads the requested shift', () => {
    expect(distinctIdofHours([idof({ shift: 'ns', hours: 10 })], 'day', REF)).toEqual([])
    expect(distinctIdofHours([idof({ shift: 'ns', hours: 10 })], 'night', REF)).toEqual([10])
  })
})

describe('deriveIdofShiftRows', () => {
  it('derives a day row (12h, no window, idof basis) from a day-only IDOF ledger', () => {
    const rows = deriveIdofShiftRows(DET, 'NCR', [idof({ shift: 'ds', hours: 12 })], REF)
    expect(rows).toEqual([{
      detachmentId: 'det-1', store: 'PS Test Store', city: 'Makati',
      region: 'NCR', shift: 'day', hours: 12, window: null, basis: 'idof',
    }])
  })

  it('derives both shifts when both have live IDOF posts', () => {
    const rows = deriveIdofShiftRows(DET, 'Visayas', [idof({ shift: 'ds' }), idof({ shift: 'ns', hours: 10 })], REF)
    expect(rows.map((r) => [r.shift, r.hours])).toEqual([['day', 12], ['night', 10]])
  })

  it('emits nothing for an empty ledger or a shift decreased away to zero', () => {
    expect(deriveIdofShiftRows(DET, 'NCR', [], REF)).toEqual([])
    // increase 1 then decrease 1 → shiftHasPost nets to zero (invariant #3 pattern)
    const netted = [idof({ shift: 'ds', count: 1 }), idof({ shift: 'ds', count: 1, request_type: 'decrease' })]
    expect(deriveIdofShiftRows(DET, 'NCR', netted, REF)).toEqual([])
  })

  it('uses the lowest distinct rate when rates are mixed (nonstandard-hours DQ flags it elsewhere)', () => {
    const rows = deriveIdofShiftRows(DET, 'NCR', [idof({ shift: 'ds', hours: 12 }), idof({ shift: 'ds', hours: 10 })], REF)
    expect(rows[0].hours).toBe(10)
  })

  it('falls back to 12h for a live post with no permanent-increase rate (temporary-only)', () => {
    // shiftHasPost counts temporary posts; distinctIdofHours does not → default 12
    const rows = deriveIdofShiftRows(DET, 'NCR', [idof({ shift: 'ds', post_type: 'temporary', hours: 8 })], REF)
    expect(rows).toHaveLength(1)
    expect(rows[0].hours).toBe(12)
  })
})

// Catches (#2336): a saved-count store with no duty windows and no IDOF rows deriving no shift row at all ("none").
describe('deriveIdofShiftRows with the count ledger', () => {
  it('a saved-count store with no duty windows gets a DS row with the default hours, not none', () => {
    const count = countLedgerForStore([], { id: DET.id, ds_count: 1, ns_count: 0, status: 'operational', start_date: null }, false)
    const rows = deriveIdofShiftRows(DET, 'NCR', [], REF, count)
    expect(rows.map((r) => [r.shift, r.hours])).toEqual([['day', 12]])
  })
})
