// app/dashboard/reports/securityassistant/inspection/det/__tests__/update-det.test.ts
// updateSAInspectionDet (sa_inspections_det): a trashed row is never editable, and an
// UPDATE that matches 0 rows (RLS / trashed / deleted meanwhile) is an error,
// not a silent success.
import { describe, it, expect, vi, beforeEach } from 'vitest'

const s: Record<string, unknown> = {}
const calls: string[] = []
const revalidated: string[] = []

vi.mock('next/cache', () => ({ revalidatePath: vi.fn((p: string) => { revalidated.push(p) }) }))
vi.mock('next/navigation', () => ({ redirect: vi.fn() }))
vi.mock('@/lib/auth', () => ({ findEmployeeIdForUserRead: async (supabase: unknown, userId: string) => ({ employeeId: await (await import('@/lib/auth')).findEmployeeIdForUser(supabase, userId), readFailed: false }), findEmployeeIdForUser: vi.fn(), requireUser: vi.fn() }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: vi.fn(), rateLimitError: vi.fn() }))
vi.mock('@/lib/supabase/idempotency', async (orig) => await orig())
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'u1' } } }) },
    from: (tbl: string) => {
      if (tbl === 'profiles') {
        return { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: s.profile === undefined ? { roles: (s.roles as string[]) ?? ['sa'], status: 'active' } : s.profile, error: s.profileError ?? null }) }) }) }
      }
      if (tbl === 'sa_payroll_dmcs') {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const q: any = {}
        for (const m of ['select', 'eq', 'lte', 'gte']) q[m] = () => q
        q.then = (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => {
          calls.push('dmc-read')
          return Promise.resolve({ data: s.dmcError ? null : (s.dmcRows ?? []), error: s.dmcError ?? null }).then(res, rej)
        }
        return q
      }
      calls.push(`from:${tbl}`)
      return {
        select: () => ({
          eq: () => ({
            is: (col: string, v: unknown) => ({
              single: async () => {
                calls.push(`read.is(${col},${String(v)})`)
                // A real trashed row is hidden by .is('deleted_at', null); the mock honours that.
                return { data: s.trashed ? null : (s.existing ?? recentRow()) }
              },
            }),
            single: async () => { calls.push('read.unfiltered'); return { data: s.existing ?? recentRow() } },
          }),
        }),
        update: (p: unknown) => ({ _p: (s.payload = p),
          eq: () => ({
            select: (cols: string) => ({
              then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => {
                calls.push(`update+select(${cols})`)
                return Promise.resolve({ data: s.updatedRows ?? [{ id: 'det-1' }], error: s.updateError ?? null }).then(res, rej)
              },
            }),
            then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => {
              calls.push('update')
              return Promise.resolve({ data: null, error: s.updateError ?? null }).then(res, rej)
            },
          }),
        }),
      }
    },
    storage: { from: () => ({ upload: async () => ({ error: null }), getPublicUrl: () => ({ data: { publicUrl: 'https://x' } }) }) },
  }),
}))

import { updateSAInspectionDet } from '../actions'
import { todayPHT, addDaysPHT } from '@/lib/datetime/pht'
import { MSG_VISIT_EDIT_COLLIDES, MSG_ADMIN_ONLY_ADD, MSG_ADMIN_ONLY_CHANGE, MSG_EDIT_PERIOD_LOCKED, MSG_EDIT_TOO_OLD, MSG_PERIOD_CHECK_FAILED } from '@/lib/sa-inspections/visit-fields'

// A recent UNDATED row filed now by the caller (u1), SA record sa-1.
function recentRow() {
  return { submitted_by: 'u1', sa_id: 'sa-1', photo_url: null, submitted_at: new Date().toISOString(), visit_date: null, end_date: null, time_in: null, time_out: null }
}
const datedRow = (daysBack: number) => {
  const d = addDaysPHT(todayPHT(), -daysBack)
  return { ...recentRow(), visit_date: d, end_date: d, time_in: '10:00:00', time_out: '11:00:00' }
}
const fd = (o: Record<string, string>) => { const f = new FormData(); for (const [k, v] of Object.entries(o)) f.set(k, v); return f }
const sameVisit = (row: { visit_date: string | null }) =>
  fd({ visit_fields_v: '1', visit_date: row.visit_date as string, end_date: row.visit_date as string, time_in: '10:00', time_out: '11:00', remarks: 'edited' })

const NOTHING_SAVED = 'Nothing was saved — this inspection may have been deleted or you no longer have access. Reload and try again.'

beforeEach(() => {
  for (const k of Object.keys(s)) delete s[k]
  calls.length = 0; revalidated.length = 0
})

describe('updateSAInspectionDet (sa_inspections_det)', () => {
  it('a trashed row is Record not found: the read filters deleted_at and nothing is updated', async () => {
    s.trashed = true
    expect(await updateSAInspectionDet('det-1', {}, new FormData())).toEqual({ error: 'Record not found.' })
    expect(calls).toContain('read.is(deleted_at,null)')
    expect(calls.some((c) => c.startsWith('update'))).toBe(false)
    expect(revalidated).toEqual([])
  })

  it('an update that matches 0 rows returns the nothing-saved error and does not revalidate', async () => {
    s.updatedRows = []
    expect(await updateSAInspectionDet('det-1', {}, new FormData())).toEqual({ error: NOTHING_SAVED })
    expect(revalidated).toEqual([])
  })

  it('an update that matches the row is a success: it asks for the row back and revalidates', async () => {
    s.updatedRows = [{ id: 'det-1' }]
    expect(await updateSAInspectionDet('det-1', {}, new FormData())).toEqual({ success: true })
    expect(calls).toContain('update+select(id)')
    expect(revalidated).toHaveLength(1)
  })

  // Catches: an edit (times, date or site) onto a live visit of the same SA showing the raw 23505 text, or no useful copy.
  it('an edit that collides on the visit index (#2327) gets the fixed collision message, not the raw text', async () => {
    s.updateError = { code: '23505', message: 'duplicate key value violates unique constraint "uq_x_sa_visit_once"' }
    expect(await updateSAInspectionDet('det-1', {}, new FormData())).toEqual({ error: MSG_VISIT_EDIT_COLLIDES })
    expect(revalidated).toEqual([])
  })

  it('a database error is surfaced as-is', async () => {
    s.updateError = { message: 'db down' }
    expect(await updateSAInspectionDet('det-1', {}, new FormData())).toEqual({ error: 'db down' })
    expect(revalidated).toEqual([])
  })

  // Owner decision 2026-10-06: a supervisor who is not also an SA may not edit, not
  // even a row they filed. Every real SA carries `supervisor` too, so the gate is
  // canOpenSoundoffInspection, never "is a supervisor".
  it.each([[['supervisor']], [['guard', 'supervisor']]])('refuses %j even on their own row: nothing is updated', async (roles) => {
    s.roles = roles
    expect(await updateSAInspectionDet('det-1', {}, new FormData())).toEqual({ error: 'You do not have permission to edit this inspection.' })
    expect(calls.some((c) => c.startsWith('update'))).toBe(false)
    expect(revalidated).toEqual([])
  })

  it('a profile read ERROR is retryable (retryAfter), not a permission denial; nothing is updated', async () => {
    s.profileError = { message: 'db down' }
    expect(await updateSAInspectionDet('det-1', {}, new FormData())).toEqual({
      error: 'Could not verify your access right now. Please try again.', retryAfter: 30,
    })
    expect(calls.some((c) => c.startsWith('update'))).toBe(false)
  })

  it('a MISSING profile row (no error) stays fail-closed', async () => {
    s.profile = null
    expect(await updateSAInspectionDet('det-1', {}, new FormData())).toEqual({ error: 'You do not have permission to edit this inspection.' })
  })

  it('lets an SA-shaped profile (guard + supervisor + sa) edit their own row', async () => {
    s.roles = ['guard', 'supervisor', 'sa']
    expect(await updateSAInspectionDet('det-1', {}, new FormData())).toEqual({ success: true })
  })

  // Admin TIER, not the injected 'admin' bit: a super_admin-only and a department_manager-only
  // profile (no 'admin' in roles) may edit a row someone else filed.
  it.each([[['admin']], [['super_admin']], [['department_manager']]])(
    'lets %j edit a row someone else filed',
    async (roles) => {
      s.roles = roles
      s.existing = { ...recentRow(), submitted_by: 'u2' }
      expect(await updateSAInspectionDet('det-1', {}, new FormData())).toEqual({ success: true })
    },
  )

  it('refuses an SA editing a row someone else filed: nothing is updated', async () => {
    s.roles = ['supervisor', 'sa']
    s.existing = { ...recentRow(), submitted_by: 'u2' }
    expect(await updateSAInspectionDet('det-1', {}, new FormData())).toEqual({ error: 'You do not have permission to edit this inspection.' })
    expect(calls.some((c) => c.startsWith('update'))).toBe(false)
  })
})

describe('updateSAInspectionDet: owner edit window, period lock and visit fields (every edit, not only date changes)', () => {
  it('a non-admin owner editing a row 8 days old (remarks only) is refused: no update', async () => {
    s.existing = datedRow(8)
    expect(await updateSAInspectionDet('det-1', {}, sameVisit(datedRow(8)))).toEqual({ error: MSG_EDIT_TOO_OLD })
    expect(calls.some((c) => c.startsWith('update'))).toBe(false)
  })
  it('a row exactly 7 days old passes, and the patch carries no visit columns', async () => {
    s.existing = datedRow(7)
    expect(await updateSAInspectionDet('det-1', {}, sameVisit(datedRow(7)))).toEqual({ success: true })
    expect(Object.keys(s.payload as object)).not.toContain('visit_date')
    expect(Object.keys(s.payload as object)).not.toContain('time_in')
    expect(Object.keys(s.payload as object)).not.toContain('time_spent_mins')
  })
  it('a recent row in an approved / submitted period is refused with the edit-lock copy (permanent)', async () => {
    s.existing = datedRow(1)
    s.dmcRows = [{ review_status: 'approved', submitted_at: null }]
    expect(await updateSAInspectionDet('det-1', {}, sameVisit(datedRow(1)))).toEqual({ error: MSG_EDIT_PERIOD_LOCKED })
    expect(calls.some((c) => c.startsWith('update'))).toBe(false)
  })
  it('a DMC read error is retryable, not a refusal', async () => {
    s.existing = datedRow(1)
    s.dmcError = { message: 'down' }
    expect(await updateSAInspectionDet('det-1', {}, sameVisit(datedRow(1)))).toEqual({ error: MSG_PERIOD_CHECK_FAILED, retryAfter: 30 })
    expect(calls.some((c) => c.startsWith('update'))).toBe(false)
  })
  it('an admin edits an expired row and a locked-period row (no window, no lookup)', async () => {
    s.roles = ['super_admin']
    s.existing = { ...datedRow(8), submitted_by: 'u2' }
    s.dmcRows = [{ review_status: 'approved', submitted_at: null }]
    expect(await updateSAInspectionDet('det-1', {}, sameVisit(datedRow(8)))).toEqual({ success: true })
    expect(calls).not.toContain('dmc-read')
  })
  it('a non-admin changing the date or a time of a dated row gets MSG_ADMIN_ONLY_CHANGE', async () => {
    s.existing = datedRow(1)
    const f = fd({ visit_fields_v: '1', visit_date: datedRow(1).visit_date as string, end_date: datedRow(1).visit_date as string, time_in: '10:00', time_out: '11:30' })
    expect(await updateSAInspectionDet('det-1', {}, f)).toEqual({ error: MSG_ADMIN_ONLY_CHANGE })
  })
  it('an admin span change recomputes time_spent_mins from the span (the form no longer posts it)', async () => {
    s.roles = ['super_admin']
    s.existing = { ...datedRow(1), submitted_by: 'u2' }
    const d = datedRow(1).visit_date as string
    expect(await updateSAInspectionDet('det-1', {}, fd({ visit_fields_v: '1', visit_date: d, end_date: d, time_in: '10:00', time_out: '11:30', time_spent_mins: '5' }))).toEqual({ success: true })
    expect(s.payload).toMatchObject({ visit_date: d, end_date: d, time_in: '10:00', time_out: '11:30', time_spent_mins: 90 })
  })
  it('an admin adds the visit dates to an undated row (time_spent_mins derived)', async () => {
    s.roles = ['super_admin']
    s.existing = { ...recentRow(), submitted_by: 'u2' }
    const d = addDaysPHT(todayPHT(), -1)
    expect(await updateSAInspectionDet('det-1', {}, fd({ visit_fields_v: '1', visit_date: d, end_date: d, time_in: '09:00', time_out: '10:00' }))).toEqual({ success: true })
    expect(s.payload).toMatchObject({ visit_date: d, end_date: d, time_spent_mins: 60 })
  })
  it('a non-admin may correct the times of a recent UNDATED row, but posting a date is MSG_ADMIN_ONLY_ADD; time_spent_mins is left out', async () => {
    s.existing = recentRow()
    expect(await updateSAInspectionDet('det-1', {}, fd({ time_in: '09:00', time_out: '10:00' }))).toEqual({ success: true })
    expect(s.payload).toMatchObject({ time_in: '09:00', time_out: '10:00' })
    expect(Object.keys(s.payload as object)).not.toContain('time_spent_mins')
    const d = addDaysPHT(todayPHT(), -1)
    expect(await updateSAInspectionDet('det-1', {}, fd({ visit_fields_v: '1', visit_date: d, end_date: d, time_in: '09:00', time_out: '10:00' }))).toEqual({ error: MSG_ADMIN_ONLY_ADD })
  })
})
