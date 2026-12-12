import { describe, it, expect, vi, beforeEach } from 'vitest'

// Failure caught: "Accept grade…" asked the editor to confirm the road-time letter (routed minutes) while the action saved the straight-line letter, so an
// admin-verified override was written for a grade the editor never saw. The action now works the grade out like the Travel list and refuses a different letter.

const update = vi.fn()
let route: { freeflow_minutes: number | null; status: string } | null = null
let routeError: { message: string } | null = null
let bulkError: { message: string } | null = null
const bulkFilters: Array<[string, ...unknown[]]> = []

vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: async () => ({ ok: true, access: { isAdmin: true, userId: 'u1' } }) }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: async () => ({ allowed: true }), rateLimitError: () => ({ message: 'limited' }) }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: vi.fn(), AUDIT_ACTIONS: { travel_grade: { accept: 'accept', geocode_bulk: 'geocode_bulk' } } }))
vi.mock('@/lib/geo/geocode-employee', () => ({ geocodeEmployees: vi.fn(async () => ({ attempted: 0, geocoded: 0, failed: 0, skippedNoAddress: 0 })) }))
vi.mock('@/lib/geo/routes', () => ({ computeRoute: vi.fn() }))
vi.mock('@/lib/accessibility/nudge', () => ({ runAccessibilityNudge: vi.fn() }))
vi.mock('@/lib/notifications/dispatch', () => ({ isKindDisabled: vi.fn() }))
vi.mock('@/lib/supabase/admin', () => {
  // About 3.7 km apart: 15 min at the straight-line speed, grade A.
  const employee = {
    id: 'e1', detachment_id: 'd1', street: 'S', barangay: 'B', city: 'C', latitude: 14.6, longitude: 121.0, geocode_precision: 'rooftop',
    detachments: { latitude: 14.6, longitude: 121.034 },
  }
  const reader = (table: string) => ({
    select: () => {
      // eq().maybeSingle() is the single-row reads; the not/is/order/limit chain is the bulk lookup's query (its filters are recorded).
      const q: Record<string, unknown> = {
        eq: () => ({ maybeSingle: async () => ({ data: table === 'employees' ? employee : route, error: table === 'employees' ? null : routeError }) }),
        limit: async () => ({ data: bulkError ? null : [], error: bulkError }),
      }
      for (const m of ['not', 'is', 'order']) q[m] = (...a: unknown[]) => { bulkFilters.push([m, ...a]); return q }
      return q
    },
  })
  return {
    createAdminClient: () => ({ from: reader }),
    createAdminClientAs: () => ({ from: () => ({ update: (v: unknown) => { update(v); return { eq: async () => ({ error: null }) } } }) }),
  }
})

import { acceptComputedGrade, geocodeUngraded } from '../travel-actions'

beforeEach(() => { update.mockReset(); route = null; routeError = null; bulkError = null; bulkFilters.length = 0 })

describe('acceptComputedGrade expected grade', () => {
  it('refuses when the confirmed letter is not the one it would save (a cached road route says D, the straight line says A)', async () => {
    route = { freeflow_minutes: 60, status: 'ok' } // 60 x 1.6 = 96 min: D
    const r = await acceptComputedGrade('e1', 'A')
    expect(r.ok).toBe(false)
    expect(update).not.toHaveBeenCalled()
  })

  it('saves the grade the editor confirmed when it matches the road-time grade', async () => {
    route = { freeflow_minutes: 60, status: 'ok' }
    const r = await acceptComputedGrade('e1', 'D')
    expect(r).toEqual({ ok: true, message: 'Accepted grade D.' })
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ travel_grade_admin: 'D' }))
  })

  it('with no cached route the straight-line grade is the one saved', async () => {
    const r = await acceptComputedGrade('e1', 'A')
    expect(r.ok).toBe(true)
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ travel_grade_admin: 'A' }))
  })
})

// Failure caught: a failed route-cache read dropped to the straight-line grade, so an override was written for a letter a cached road route (D) would have refused.
describe('acceptComputedGrade route-cache read error', () => {
  it('returns a retryable failure and writes nothing', async () => {
    routeError = { message: 'boom' }
    const r = await acceptComputedGrade('e1', 'A')
    expect(r.ok).toBe(false)
    expect(update).not.toHaveBeenCalled()
  })
})

// Failure caught: the bulk lookup picked homes that already failed or were dismissed (the button's count skips them), so repeated paid runs re-tried the same
// capped batch in id order and never reached homes never tried.
describe('geocodeUngraded eligibility', () => {
  it('only picks homes never tried (no precision) and not dismissed, like the never_geocoded count', async () => {
    await geocodeUngraded()
    expect(bulkFilters).toEqual(expect.arrayContaining([
      ['is', 'latitude', null],
      ['is', 'geocode_precision', null],
      ['is', 'address_fix_dismissed_at', null],
    ]))
  })

  // Failure caught: a failed read of the homes to look up said there was nothing left to look up, so an editor was told the work was done when nothing was read.
  it('a failed read returns a retryable failure, not the "no homes waiting" message', async () => {
    bulkError = { message: 'boom' }
    const res = await geocodeUngraded()
    expect(res.ok).toBe(false)
    expect(JSON.stringify(res)).not.toContain('No homes are waiting')
  })
})
