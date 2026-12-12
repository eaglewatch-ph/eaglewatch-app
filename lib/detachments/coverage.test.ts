import { describe, it, expect } from 'vitest'
import {
  coverageStatus,
  authorizedTodayFromIdofs,
  coverageHealth,
} from './coverage'
import type { IdofEntry } from '@/types/master-lists'
import { authorizedGdsBreakdown } from '@/app/dashboard/admin/master-lists/stores/duty-utils'

describe('coverageStatus', () => {
  it('is "na" when the detachment has no authorized posts (no IDOF)', () => {
    expect(coverageStatus(0, 5)).toEqual({ state: 'na', gap: 0 })
    expect(coverageStatus(0, 0)).toEqual({ state: 'na', gap: 0 })
  })

  it('is "covered" when on-duty meets or exceeds authorized', () => {
    expect(coverageStatus(5, 5)).toEqual({ state: 'covered', gap: 0 })
    expect(coverageStatus(5, 7)).toEqual({ state: 'covered', gap: 0 })
  })

  it('is "short" with the gap when on-duty is below authorized', () => {
    expect(coverageStatus(5, 3)).toEqual({ state: 'short', gap: 2 })
    expect(coverageStatus(4, 0)).toEqual({ state: 'short', gap: 4 })
  })
})

describe('coverageHealth', () => {
  it('greys out when there is no authorized strength', () => {
    expect(coverageHealth(0, 0).health).toBe('grey')
    expect(coverageHealth(0, 5).health).toBe('grey')
  })
  it('is green when on-duty meets or beats authorized (surplus = day-off)', () => {
    expect(coverageHealth(4, 4).health).toBe('green')
    expect(coverageHealth(4, 7).health).toBe('green')
  })
  it('is red when zero on duty against real posts', () => {
    expect(coverageHealth(4, 0).health).toBe('red')
  })
  it('is red when critically short (< 50% staffed)', () => {
    expect(coverageHealth(10, 4).health).toBe('red') // 0.4
    expect(coverageHealth(3, 1).health).toBe('red')  // 0.33
  })
  it('is amber when short but materially staffed (>= 50%)', () => {
    expect(coverageHealth(10, 5).health).toBe('amber') // exactly 0.5
    expect(coverageHealth(10, 9).health).toBe('amber') // short by 1
    expect(coverageHealth(2, 1).health).toBe('amber')  // 0.5
  })
  it('reports the gap for short states', () => {
    expect(coverageHealth(10, 4).gap).toBe(6)
    expect(coverageHealth(4, 4).gap).toBe(0)
    expect(coverageHealth(0, 0).gap).toBe(0)
  })
})

// IDOF fixture builder — IMPORTANT: authorizedGdsForDate reads PER-SHIFT per-DOW
// columns (mon_ds_count for day-Monday, mon_ns_count for night-Monday — see
// DS_DOW_KEYS/NS_DOW_KEYS in duty-utils.ts). The row's `shift` field and the legacy
// `mon_count` columns are NOT read. One row carries BOTH shifts (ds + ns columns).
function idof(partial: Partial<IdofEntry>): IdofEntry {
  return {
    id: 'x', detachment_id: 'd', start_date: '2026-01-01', end_date: null,
    request_type: 'increase', post_type: 'permanent', shift: 'day',
    sun_count: 0, mon_count: 0, tue_count: 0, wed_count: 0, thu_count: 0, fri_count: 0, sat_count: 0,
    sun_ds_count: 0, mon_ds_count: 0, tue_ds_count: 0, wed_ds_count: 0, thu_ds_count: 0, fri_ds_count: 0, sat_ds_count: 0,
    sun_ns_count: 0, mon_ns_count: 0, tue_ns_count: 0, wed_ns_count: 0, thu_ns_count: 0, fri_ns_count: 0, sat_ns_count: 0,
    ...partial,
  } as unknown as IdofEntry
}

describe('authorizedTodayFromIdofs (effective = permanent + temporary)', () => {
  const today = '2026-06-08' // a Monday (T12:00:00Z) — DOW stable; reads *_mon_*_count
  it('returns 0 when there are no IDOF rows', () => {
    expect(authorizedTodayFromIdofs([], today)).toBe(0)
  })
  it('sums permanent day + night (one row, ds + ns columns)', () => {
    const rows = [idof({ post_type: 'permanent', mon_ds_count: 3, mon_ns_count: 2 })]
    expect(authorizedTodayFromIdofs(rows, today)).toBe(5)
  })
  it('INCLUDES augmentation (temporary increase) posts', () => {
    const rows = [
      idof({ post_type: 'permanent', mon_ds_count: 3, mon_ns_count: 2 }),
      idof({ post_type: 'temporary', mon_ds_count: 1, mon_ns_count: 1 }), // augmentation
    ]
    expect(authorizedTodayFromIdofs(rows, today)).toBe(7)
  })
  it('SUBTRACTS a temporary reduction (it used to be ignored)', () => {
    const rows = [
      idof({ post_type: 'permanent', mon_ds_count: 3, mon_ns_count: 2 }),
      idof({ post_type: 'temporary', request_type: 'decrease', mon_ds_count: 1 }),
    ]
    expect(authorizedTodayFromIdofs(rows, today)).toBe(4)
  })
  it('a reduction larger than the permanent line floors that shift at 0', () => {
    const rows = [
      idof({ post_type: 'permanent', mon_ds_count: 2, mon_ns_count: 2 }),
      idof({ post_type: 'temporary', request_type: 'decrease', mon_ds_count: 5 }),
    ]
    expect(authorizedTodayFromIdofs(rows, today)).toBe(2) // DS 0 + NS 2
  })
})

describe('snapshot authorized ⟺ Command Drawer card (criterion #4)', () => {
  const today = '2026-06-08' // Monday — reuses the shared `idof` builder (Task 2)
  it('equals the drawer grand total even with augmentation present', () => {
    const rows = [
      idof({ post_type: 'permanent', mon_ds_count: 4, mon_ns_count: 3 }),
      idof({ post_type: 'temporary', mon_ds_count: 2, mon_ns_count: 1 }), // augmentation
    ]
    const dsB = authorizedGdsBreakdown(rows, today, 'day')
    const nsB = authorizedGdsBreakdown(rows, today, 'night')
    const drawerGrand = dsB.permanent + dsB.temporary + nsB.permanent + nsB.temporary
    expect(authorizedTodayFromIdofs(rows, today)).toBe(drawerGrand)
    expect(drawerGrand).toBe(10) // sanity: day(4+2) + night(3+1)
  })
  it('equals the drawer grand total with a temporary reduction too', () => {
    const rows = [
      idof({ post_type: 'permanent', mon_ds_count: 4, mon_ns_count: 3 }),
      idof({ post_type: 'temporary', request_type: 'decrease', mon_ds_count: 1, mon_ns_count: 5 }),
    ]
    const dsB = authorizedGdsBreakdown(rows, today, 'day')
    const nsB = authorizedGdsBreakdown(rows, today, 'night')
    expect(dsB.temporary).toBe(-1)
    expect(nsB.temporary).toBe(-3) // floored: NS 3 − 5 → 0, so the delta is −3
    const drawerGrand = dsB.permanent + dsB.temporary + nsB.permanent + nsB.temporary
    expect(authorizedTodayFromIdofs(rows, today)).toBe(drawerGrand)
    expect(drawerGrand).toBe(3)
  })
})
