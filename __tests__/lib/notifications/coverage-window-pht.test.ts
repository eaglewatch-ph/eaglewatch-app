// The "supervisors with active DAR coverage TODAY" fold, at the PHT day
// boundary.
//
// `dar_supervisor_coverage.covering_from` / `covering_until` are `date` columns
// holding PHT calendar days. Three call sites resolved the operand for that
// comparison with a bare `new Date().toISOString().slice(0, 10)` — which is UTC,
// and therefore still YESTERDAY for the first eight hours of every PHT day:
//
//   lib/notifications/resolve-audience.ts   (registry routing)
//   lib/notifications/supervisor-notify.ts  (legacy routing)
//   lib/deployment-soundoff/notifications.ts (personal inbox, cron sweep)
//
// Consequence, every day between 00:00 and 08:00 PHT: a stand-in whose window
// STARTS today is not notified, and the one whose window ENDED yesterday still
// is. That window is exactly when a night-shift DAR is filed, so it is not a
// theoretical edge.
//
// These tests drive the registry path end-to-end with a fake clock parked in
// that window. The final case is the positive control: it asserts the naive UTC
// operand would have produced the WRONG recipient set, so if the fix is ever
// reverted the suite goes red instead of quietly passing.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

/** 01:00 PHT on 2026-09-14 === 17:00 UTC on 2026-09-13. UTC and PHT disagree
 *  about which calendar day it is — the whole point of the fix. */
const INSIDE_THE_GAP = new Date('2026-09-13T17:00:00.000Z')
const PHT_TODAY = '2026-09-14'
const UTC_TODAY = '2026-09-13'

const DET = 'det-1'
/** A stand-in whose coverage window opens TODAY (PHT) and runs a week. */
const COVERAGE = { from: '2026-09-14', until: '2026-09-20', userId: 'stand-in-user' }
/** The primary supervisor, always in scope regardless of the date operand. */
const PRIMARY = 'primary-user'

/** Records the operands every query was built with, so a test can assert on the
 *  date that actually reached PostgREST rather than only on the outcome. */
let coverageFilters: { lte?: string; gte?: string }

function employeeRow(userId: string) {
  return { employees: { user_id: userId, linked_user_ids: [], status: 'on_duty' } }
}

vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from(table: string) {
      // A thenable builder: every filter method returns `this`, and awaiting it
      // resolves the rows for whichever table was named. Mirrors how supabase-js
      // behaves (it resolves, it does not throw).
      const builder: Record<string, unknown> = {
        select: () => builder,
        eq: () => builder,
        is: () => builder,
        in: (_col: string, ids: string[]) => ({
          // profiles active-check: every id asked about is active here.
          then: (resolve: (v: unknown) => void) =>
            resolve({ data: ids.map((id) => ({ id })), error: null }),
        }),
        lte: (_col: string, v: string) => { coverageFilters.lte = v; return builder },
        gte: (_col: string, v: string) => { coverageFilters.gte = v; return builder },
        then: (resolve: (v: unknown) => void) => {
          if (table === 'detachment_supervisors') {
            return resolve({ data: [employeeRow(PRIMARY)], error: null })
          }
          if (table === 'dar_supervisor_coverage') {
            // Simulate the DB honestly: the row comes back only when the
            // operand actually falls inside the window.
            const today = coverageFilters.lte ?? ''
            const hit = COVERAGE.from <= today && COVERAGE.until >= today
            return resolve({ data: hit ? [employeeRow(COVERAGE.userId)] : [], error: null })
          }
          return resolve({ data: [], error: null })
        },
      }
      return builder
    },
  }),
}))

import { resolveAudience } from '@/lib/notifications/resolve-audience'
import { planAudience } from '@/lib/notifications/audience'
import { todayPHT } from '@/lib/datetime/pht'

beforeEach(() => {
  coverageFilters = {}
  vi.useFakeTimers()
  vi.setSystemTime(INSIDE_THE_GAP)
})
afterEach(() => { vi.useRealTimers() })

describe('detachment_supervisor coverage window is resolved in PHT, not UTC', () => {
  it('the fake clock really does straddle the day boundary (guards the fixture)', () => {
    // If this ever stops holding, every assertion below becomes vacuous.
    expect(todayPHT()).toBe(PHT_TODAY)
    expect(new Date().toISOString().slice(0, 10)).toBe(UTC_TODAY)
    expect(PHT_TODAY).not.toBe(UTC_TODAY)
  })

  it('filters the coverage window on the PHT calendar day', async () => {
    await resolveAudience(planAudience([{ t: 'detachment_supervisor' }]), { detachmentId: DET })
    expect(coverageFilters.lte).toBe(PHT_TODAY)
    expect(coverageFilters.gte).toBe(PHT_TODAY)
  })

  it('notifies a stand-in whose coverage window STARTS today, at 01:00 PHT', async () => {
    const ids = await resolveAudience(planAudience([{ t: 'detachment_supervisor' }]), { detachmentId: DET })
    expect(new Set(ids)).toEqual(new Set([PRIMARY, COVERAGE.userId]))
  })

  it('POSITIVE CONTROL: the naive UTC operand would have dropped that stand-in', () => {
    // Not a test of production code — a test of the fixture's discriminating
    // power. With UTC_TODAY as the operand the window has not opened yet, so the
    // pre-fix code returned the primary supervisor alone and the site's actual
    // stand-in heard nothing. If this expectation ever flips, the two cases
    // above have stopped being able to fail.
    const hitUnderUtc = COVERAGE.from <= UTC_TODAY && COVERAGE.until >= UTC_TODAY
    const hitUnderPht = COVERAGE.from <= PHT_TODAY && COVERAGE.until >= PHT_TODAY
    expect(hitUnderUtc).toBe(false)
    expect(hitUnderPht).toBe(true)
  })
})
