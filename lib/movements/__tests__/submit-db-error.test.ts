import { describe, it, expect, vi, beforeEach } from 'vitest'

// A database error's own text (table / constraint names) must never reach the browser: submitMovement's result is
// handed to the client verbatim by the 'use server' wrappers. A deliberate business-rule raise (P0001) still passes.

const RAW = 'insert or update on table "guard_movement_reports" violates foreign key constraint "gmr_guard_fk"'

const { state } = vi.hoisted(() => ({
  state: {
    isAdmin: false,
    movementType: 'x',
    insertError: null as { code?: string; message: string } | null,
    blockError: null as { code?: string; message: string } | null,
    pres: [{ ok: true, rbtd: null }] as Array<{ ok: boolean; rbtd?: { id: string; reviewStatus: string } | null }>,
    inserts: 0,
    reads: 0,
    scope: vi.fn(async (..._a: unknown[]) => true),
  },
}))

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@sentry/nextjs', () => ({ addBreadcrumb: vi.fn() }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: async () => ({ allowed: true }), rateLimitError: () => ({ message: 'limited' }) }))
vi.mock('@/lib/rate-limit/check', () => ({ peekRateLimit: async () => ({ allowed: true, remaining: 300 }) }))   // the look-before-upload (R2-B4); the quota itself is gm_submit_movement's
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: async () => ({ ok: true, access: { isAdmin: state.isAdmin } }) }))
vi.mock('@/lib/audit-log', () => ({ AUDIT_ACTIONS: { movement: { create: 'movement.create' } }, logAuditEvent: vi.fn(async () => {}) }))
vi.mock('../notifications', () => ({ fireMovementNotification: vi.fn() }))
vi.mock('../discipline-notice', () => ({ kickDisciplineNotice: vi.fn(), kickOwedDisciplineNoticesForGuard: vi.fn() }))
vi.mock('../links', async (orig) => ({ ...(await orig<typeof import('../links')>()), getPendingRbtdForGuard: async () => (state.pres.length > 1 ? state.pres.shift() : state.pres[0]) }))
vi.mock('@/lib/guard-requests/guard-scope', () => ({ isGuardOnRoster: (...a: unknown[]) => state.scope(...a) }))
vi.mock('../duplicate', () => ({ findDuplicateMovement: async () => null, DUP_AUTOFLAG_NOTES: 'dup' }))
vi.mock('../payload', () => ({
  parseMovementPayload: () => ({
    ok: true,
    attachments: [],
    payload: { movement_type: state.movementType, detachment_id: 'd1', guard_id: 'g1', effective_date: '2026-11-13' },
  }),
  uploadAttachment: vi.fn(),
}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({ rpc: async () => ({ data: null, error: state.blockError }) }),
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'u1' } } }) },
    // gm_submit_movement is the one door for a supervisor / RBTD row (#2900 PR 6): state.insertError is ITS error, state.inserts counts its calls
    rpc: async (fn: string) => {
      if (fn !== 'gm_submit_movement') return { data: null, error: { code: 'PGRST202' }, status: 404 }
      state.inserts++
      return state.insertError
        ? { data: null, error: state.insertError, status: 400 }
        : { data: { status: 'committed', id: 'm1', duplicate_of: null, review_status: 'pending', licence_hold: null, rbtd_violation_count: null, rbtd_is_discipline_case: null }, error: null, status: 200 }
    },
    from: (table: string) => {
      const chain: Record<string, unknown> = {}
      for (const m of ['select', 'eq', 'order', 'limit']) chain[m] = () => chain
      chain.maybeSingle = async () => { state.reads++; return ({ data: table === 'employees' ? { status: 'on_duty' } : null }) }
      chain.insert = () => { state.inserts++; return { select: () => ({ single: async () => ({ data: null, error: state.insertError }) }) } }
      return chain
    },
    storage: { from: () => ({ upload: async () => ({ error: null }), getPublicUrl: () => ({ data: null }) }) },
  }),
}))

import { submitMovement } from '../submit'
import { kickDisciplineNotice, kickOwedDisciplineNoticesForGuard } from '../discipline-notice'
import { COMMIT_REFUSED_MESSAGE } from '@/lib/movements/status-transitions'
import { SUPERVISOR_FILABLE_MOVEMENT_TYPES } from '@/lib/quick-file/available-types'

beforeEach(() => {
  state.isAdmin = false
  state.movementType = [...SUPERVISOR_FILABLE_MOVEMENT_TYPES][0]
  state.insertError = null
  state.blockError = null
  state.pres = [{ ok: true, rbtd: null }]
  state.inserts = 0
  state.reads = 0
  state.scope.mockClear()
  state.scope.mockResolvedValue(true)
  vi.mocked(kickDisciplineNotice).mockClear()
  vi.mocked(kickOwedDisciplineNoticesForGuard).mockClear()
})

// The scope check reads the guard id the FORM names; submitMovement refuses unless the parsed payload names the same guard (F8).
const formFor = (guardId = 'g1') => { const fd = new FormData(); fd.set('guardId', guardId); fd.set('detachmentId', 'd1'); return fd }

describe('submitMovement — database errors never reach the browser', () => {
  it('a failed insert returns fixed text, not the database message', async () => {
    state.insertError = { code: '23503', message: RAW }
    const res = await submitMovement(formFor(), { audience: 'supervisor', supervisorScopeIds: ['d1'] })
    expect(res).toEqual({ ok: false, error: 'Could not file the movement. Please try again.' })
  })

  it('a deliberate business-rule raise (P0001) from the insert is still passed through', async () => {
    state.insertError = { code: 'P0001', message: 'Payroll period is closed' }
    const res = await submitMovement(formFor(), { audience: 'supervisor', supervisorScopeIds: ['d1'] })
    expect(res).toEqual({ ok: false, error: 'Payroll period is closed' })
  })

  it('a failed blocking-tag lookup returns fixed text, not the database message', async () => {
    state.isAdmin = true
    state.movementType = 'assignment_order'
    state.blockError = { code: '42883', message: 'function has_blocking_tag(uuid) does not exist' }
    const res = await submitMovement(new FormData(), { audience: 'admin' })
    expect(res).toEqual({ ok: false, error: 'Could not check this guard for blocking tags. Please try again.' })
  })
})

describe('submitMovement — one open back-to-duty request per guard', () => {
  const INDEX_ERR = { code: '23505', message: 'duplicate key value violates unique constraint "gmr_one_open_rbtd_per_guard"' }
  const rbtdForm = () => { const fd = new FormData(); fd.set('movementType', 'request_back_to_duty'); fd.set('guardId', 'g1'); return fd }
  beforeEach(() => { state.movementType = 'request_back_to_duty' })

  // Catches a failed pre-check read filing anyway (fails OPEN): two requests could both be filed on an unproven check.
  it('a pre-check read error refuses and files nothing', async () => {
    state.isAdmin = true
    state.pres = [{ ok: false }]
    const res = await submitMovement(rbtdForm(), { audience: 'admin' })
    expect(res).toEqual({ ok: false, error: 'Could not check for an open back-to-duty request. Nothing was filed; try again.' })
    expect(state.inserts).toBe(0)
  })
  // Catches the supervisor learning the status of (or a link to) a request they may not see (spec 9.3).
  it('supervisor, in-scope guard whose open request they cannot see: the index refusal is the fixed sentence, no id', async () => {
    state.insertError = INDEX_ERR
    const res = await submitMovement(rbtdForm(), { audience: 'supervisor', supervisorScopeIds: ['d1'] })
    expect(res).toEqual({ ok: false, error: 'Deployment already has an open back-to-duty request for this guard.' })
  })
  // Catches the admin refusal lacking the open request's id: the form could not offer "Open it".
  it('admin: the index refusal names the guard and carries the open request id (one re-read)', async () => {
    state.isAdmin = true
    state.insertError = INDEX_ERR
    state.pres = [{ ok: true, rbtd: null }, { ok: true, rbtd: { id: 'r1', reviewStatus: 'pending' } }]
    const res = await submitMovement(rbtdForm(), { audience: 'admin' })
    expect(res).toEqual({ ok: false, error: 'A back-to-duty request for this guard is already open.', openRbtdId: 'r1' })
  })
  // Catches every unique violation being worded as the open-request rule.
  it('another 23505 keeps the generic text', async () => {
    state.isAdmin = true
    state.insertError = { code: '23505', message: 'duplicate key value violates unique constraint "some_other_idx"' }
    const res = await submitMovement(rbtdForm(), { audience: 'admin' })
    expect(res.ok).toBe(false)
    expect(JSON.stringify(res)).not.toContain('back-to-duty request')
  })
  // Catches the existence leak: an out-of-scope guard must get the same denial whether or not an open request exists, with no lookup or insert.
  it.each([
    ['out-of-scope guard, an open request exists', { supervisorScopeIds: ['d1'] }, false, [{ ok: true, rbtd: { id: 'r1', reviewStatus: 'pending' } }]],
    ['out-of-scope guard, none open', { supervisorScopeIds: ['d1'] }, false, [{ ok: true, rbtd: null }]],
    ['no scope ids passed (fail closed)', {}, true, [{ ok: true, rbtd: null }]],
  ])('supervisor %s: scope denial, no insert', async (_n, extra, scopeAnswer, pres) => {
    state.scope.mockResolvedValue(scopeAnswer as boolean)
    state.pres = pres as typeof state.pres
    const res = await submitMovement(rbtdForm(), { audience: 'supervisor', ...(extra as object) })
    expect(res).toEqual({ ok: false, error: 'You can only file for guards on your roster.' })
    expect(state.inserts).toBe(0)
  })
  // Catches AWOL "Guard reported back" / "+ New Movement" (admin filers) being blocked by the roster scope check.
  it('an admin filer never runs the scope check', async () => {
    state.isAdmin = true
    // the stub insert returns no row, so the call may throw after the check point; only the scope answer matters here
    const res = await submitMovement(rbtdForm(), { audience: 'admin' }).catch(() => null)
    expect(state.scope).not.toHaveBeenCalled()
    expect(JSON.stringify(res)).not.toContain('roster')
  })
})

// #3416: the discipline-case notice is an outbox on the saved row (lib/movements/discipline-notice.ts). submitMovement only KICKS its delivery: right after the save, and from a
// retry's refusal, because the save reply of the first attempt may have been lost after the database committed (the row owes the notice and the retry is refused).
describe('submitMovement — the discipline-case notice outbox is kicked', () => {
  const rbtdForm = () => { const fd = new FormData(); fd.set('movementType', 'request_back_to_duty'); fd.set('guardId', 'g1'); return fd }
  beforeEach(() => { state.movementType = 'request_back_to_duty' })

  // Catches the notice being fired from the caller's own memory again: a lost reply would then never notify.
  it('a committed back-to-duty request kicks the delivery for the saved row', async () => {
    const res = await submitMovement(rbtdForm(), { audience: 'supervisor', supervisorScopeIds: ['d1'] })
    expect(res.ok).toBe(true)
    expect(kickDisciplineNotice).toHaveBeenCalledExactlyOnceWith('m1')
  })
  // Catches a movement type other than the back-to-duty request starting a discipline delivery.
  it('another movement type kicks nothing', async () => {
    state.movementType = 'on_sick_leave'
    await submitMovement(formFor(), { audience: 'supervisor', supervisorScopeIds: ['d1'] })
    expect(kickDisciplineNotice).not.toHaveBeenCalled()
  })
  // Catches the bug: the first attempt committed but its reply was lost; the retry's pre-check finds the open request and exits, and the notice is never sent.
  it('a retry refused by the pre-check (the open request exists) kicks the owed notices of that guard', async () => {
    state.pres = [{ ok: true, rbtd: { id: 'r1', reviewStatus: 'pending' } }]
    const res = await submitMovement(rbtdForm(), { audience: 'supervisor', supervisorScopeIds: ['d1'] })
    expect(res.ok).toBe(false)
    expect(kickOwedDisciplineNoticesForGuard).toHaveBeenCalledExactlyOnceWith('g1')
    expect(kickDisciplineNotice).not.toHaveBeenCalled()
  })
  // Catches the same gap on the database's own refusal (the pre-check read an older state than the one-open-RBTD index).
  it('a retry refused by the one-open-request index kicks the owed notices of that guard', async () => {
    state.isAdmin = true
    state.insertError = { code: '23505', message: 'duplicate key value violates unique constraint "gmr_one_open_rbtd_per_guard"' }
    const res = await submitMovement(rbtdForm(), { audience: 'admin' })
    expect(res.ok).toBe(false)
    expect(kickOwedDisciplineNoticesForGuard).toHaveBeenCalledExactlyOnceWith('g1')
  })
})

describe('submitMovement — a supervisor files only for guards on their roster, for EVERY movement type', () => {
  const sup = { audience: 'supervisor' as const, supervisorScopeIds: ['d1'] }
  // Catches #2838/#2863: the roster check ran only for request_back_to_duty, so a supervisor could file sick leave / AWOL for any guard.
  it.each(['on_sick_leave', 'awol_confirmed', 'on_duty_borrowed'])('%s for a guard off the roster: refused, no guard read, no insert', async (type) => {
    state.movementType = type
    state.scope.mockResolvedValue(false)
    const res = await submitMovement(formFor(), sup)
    expect(res).toEqual({ ok: false, error: 'You can only file for guards on your roster.' })
    expect(state.scope).toHaveBeenCalledWith('g1', ['d1'], 'd1')
    expect(state.reads).toBe(0)
    expect(state.inserts).toBe(0)
  })
  // Catches a caller that forgets to pass the scope: it must be refused, never waved through.
  it('a non-admin call with no supervisorScopeIds is refused before any read (fail closed)', async () => {
    state.movementType = 'on_sick_leave'
    const res = await submitMovement(formFor(), { audience: 'supervisor' })
    expect(res).toEqual({ ok: false, error: 'You can only file for guards on your roster.' })
    expect(state.scope).not.toHaveBeenCalled()
    expect(state.reads).toBe(0)
    expect(state.inserts).toBe(0)
  })
  // Catches the roster check being applied to the allowed case wrongly (an on-roster supervisor filing must still go through).
  it('on-roster guard, on_sick_leave: the check passes and the row is inserted', async () => {
    state.movementType = 'on_sick_leave'
    state.insertError = { code: 'P0001', message: 'stop here' }
    await submitMovement(formFor(), sup)
    expect(state.scope).toHaveBeenCalledWith('g1', ['d1'], 'd1')
    expect(state.inserts).toBe(1)
  })
  // Catches the roster check being applied to admins: an admin files for any guard (relief loan, AWOL, etc).
  it('an admin filer of a non-back-to-duty type never runs the scope check and proceeds', async () => {
    state.isAdmin = true
    state.movementType = 'on_duty_borrowed'
    const res = await submitMovement(formFor(), { audience: 'admin' }).catch(() => null)
    expect(state.scope).not.toHaveBeenCalled()
    expect(JSON.stringify(res)).not.toContain('roster')
  })
  // Catches a guard id that passes the roster check but differs from the one parsed into the row (the row would be written for another guard).
  it('F8: the form names an on-roster guard but the parsed payload names another: refused, nothing written', async () => {
    state.movementType = 'on_sick_leave'
    const res = await submitMovement(formFor('g-other'), sup)
    expect(res).toEqual({ ok: false, error: COMMIT_REFUSED_MESSAGE })
    expect(state.inserts).toBe(0)
  })
})
