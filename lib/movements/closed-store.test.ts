// The TS half of the closed-store guard (#1778): the copy module and the twin of the SQL predicate gm_closed_store_conflict.
// The twin is read against the SAME truth table the pgTAP file and the sql-arms check use (closed-store-cases.json), so the
// two cannot drift.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  canOfferReassign,
  closedStoreMessage,
  parseClosedStoreReply,
  restoredWithoutStoreFollowUp,
  wouldPutGuardOnClosedStore,
} from './closed-store'

type Case = { cur_status: string | null; cur_store: string | null; new_status: string | null; new_store: string | null; conflict: boolean }
const table = JSON.parse(readFileSync(join(__dirname, '__tests__/fixtures/closed-store-cases.json'), 'utf8')) as {
  permanent_out_statuses: string[]
  case_count: number
  cases: Case[]
}

// Same symbol = same store id; "closed" is the only terminated one; "unknown" is a uuid that is no detachment (state unknown).
const ID: Record<string, string> = { open: 'store-open', closed: 'store-closed', unknown: 'store-unknown' }
const idOf = (s: string | null) => (s === null ? null : ID[s])

describe('wouldPutGuardOnClosedStore: parity with the shared truth table', () => {
  it('the table is the one the SQL side pins', () => {
    expect(table.cases).toHaveLength(table.case_count)
  })

  it.each(table.cases.map((c, i) => [i, c] as const))('case %i', (_i, c) => {
    const got = wouldPutGuardOnClosedStore({
      curStatus: c.cur_status,
      curDetachmentId: idOf(c.cur_store),
      newStatus: c.new_status,
      newDetachmentId: idOf(c.new_store),
      // the caller's lookup: true = terminated, false = open, null = no such store / not visible
      newStoreTerminated: c.new_store === null ? null : c.new_store === 'closed' ? true : c.new_store === 'open' ? false : null,
    })
    expect(got, JSON.stringify(c)).toBe(c.conflict)
  })

  it('the permanent-out list is the one lib/employee-statuses.ts holds', async () => {
    const { EMPLOYEE_INACTIVE_STATUSES } = await import('@/lib/employee-statuses')
    expect([...EMPLOYEE_INACTIVE_STATUSES].sort()).toEqual([...table.permanent_out_statuses].sort())
  })
})

describe('parseClosedStoreReply', () => {
  it('reads the three keys and tolerates nulls / junk', () => {
    expect(parseClosedStoreReply({ detachment_id: 'd1', detachment_name: 'Alpha', end_date: '2026-10-31' }))
      .toEqual({ detachmentId: 'd1', detachmentName: 'Alpha', endDate: '2026-10-31' })
    expect(parseClosedStoreReply({ detachment_id: 'd1', detachment_name: null, end_date: null }))
      .toEqual({ detachmentId: 'd1', detachmentName: null, endDate: null })
    expect(parseClosedStoreReply(null)).toEqual({ detachmentId: null, detachmentName: null, endDate: null })
    expect(parseClosedStoreReply({ detachment_id: 5, detachment_name: {}, end_date: '' }))
      .toEqual({ detachmentId: null, detachmentName: null, endDate: null })
  })
})

describe('closedStoreMessage (Design 12 copy)', () => {
  const info = { detachmentId: 'd1', detachmentName: 'Alpha Mall', endDate: '2026-10-31' }
  it('revert, confirmable', () => {
    expect(closedStoreMessage({ kind: 'revert', canConfirm: true, guardName: 'Juan Dela Cruz', ...info })).toBe(
      'Juan Dela Cruz would go back to Alpha Mall, which closed on October 31, 2026. Reopen the store first, or confirm to put the guard back without a store.',
    )
  })
  it('revert without an end date says "is closed"', () => {
    expect(closedStoreMessage({ kind: 'revert', canConfirm: true, guardName: 'Juan Dela Cruz', ...info, endDate: null })).toBe(
      'Juan Dela Cruz would go back to Alpha Mall, which is closed. Reopen the store first, or confirm to put the guard back without a store.',
    )
  })
  it('revert the actor cannot confirm (supervisor / bulk) asks for an admin', () => {
    expect(closedStoreMessage({ kind: 'revert', canConfirm: false, guardName: 'Juan Dela Cruz', ...info })).toBe(
      'Juan Dela Cruz would go back to Alpha Mall, which closed on October 31, 2026. Ask an admin to restore it.',
    )
  })
  it('apply', () => {
    expect(closedStoreMessage({ kind: 'apply', canConfirm: false, guardName: 'Juan Dela Cruz', ...info })).toBe(
      "Alpha Mall, which closed on October 31, 2026, can't take this guard. Pick an open store or cancel this movement.",
    )
    expect(closedStoreMessage({ kind: 'apply', canConfirm: false, guardName: null, ...info, endDate: null })).toBe(
      "Alpha Mall, which is closed, can't take this guard. Pick an open store or cancel this movement.",
    )
  })
  it('falls back to neutral words when the guard or store name is unknown', () => {
    expect(closedStoreMessage({ kind: 'revert', canConfirm: true, guardName: null, detachmentId: 'd1', detachmentName: null, endDate: null })).toBe(
      'The guard would go back to that store, which is closed. Reopen the store first, or confirm to put the guard back without a store.',
    )
  })
})

describe('restoredWithoutStoreFollowUp', () => {
  it('names the guard, with a neutral fallback', () => {
    expect(restoredWithoutStoreFollowUp('Juan Dela Cruz')).toBe('Juan Dela Cruz was restored without a store — reassign them.')
    expect(restoredWithoutStoreFollowUp(null)).toBe('The guard was restored without a store — reassign them.')
  })
})

describe('canOfferReassign (R1-F3)', () => {
  it('offers Reassign for an unknown or assignable restored status, never for one an Assignment Order cannot take', () => {
    expect(canOfferReassign({})).toBe(true)
    for (const s of ['on_duty', 'for_interview', 'for_ojt', 'new_guard', 'reserve']) expect(canOfferReassign({ restoredStatus: s }), s).toBe(true)
    for (const s of ['suspended', 'on_sick_leave', 'under_investigation', 'awol_unverified']) expect(canOfferReassign({ restoredStatus: s }), s).toBe(false)
  })
})
