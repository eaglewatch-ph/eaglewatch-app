import { beforeEach, describe, expect, it, vi } from 'vitest'

// lib/doc201/promise-actions.ts: HR record / set / keep-cancel / carry, supervisor "mark original collected", undo. The REAL
// document-edit gate, canEditSection, supervisor standing and coverage-window rule run; only their inputs are scripted.

const GUARD = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const SUP_USER = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const OTHER_USER = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
const DET = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const GEN = '11111111-1111-4111-8111-111111111111'
const SUB = '33333333-3333-4333-8333-333333333333'
const SUB2 = '44444444-4444-4444-8444-444444444444'
const PID = '55555555-5555-4555-8555-555555555555'
const NO_PERMISSION = "You don't have permission to do that."

const h = vi.hoisted(() => ({
  today: '2026-11-09',
  userId: 'ffffffff-ffff-4fff-8fff-ffffffffffff' as string,
  signedIn: true,
  isAdmin: true,
  editSections: { deployment: true, 'human-resources': true } as Record<string, boolean>,
  viewerEmployeeId: 'e0000000-0000-4000-8000-000000000001' as string | null,
  employeeReadFails: false,
  guard: { full_name: 'Juan Cruz', detachment_id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' } as any,
  assigned: [] as any[],
  coverage: [] as any[],
  ledgerRow: null as any,
  submission: { employee_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' } as any,
  copyRows: [] as any[],
  rpcs: [] as Array<{ fn: string; args: any }>,
  rpcResults: {} as Record<string, any>,
  revalidate: vi.fn(),
  audit: vi.fn(),
}))

vi.mock('@sentry/nextjs', () => ({ addBreadcrumb: vi.fn() }))
vi.mock('next/cache', () => ({ revalidatePath: (p: string) => h.revalidate(p) }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: (a: unknown) => { h.audit(a); return Promise.resolve() } }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: vi.fn(async () => ({ allowed: true })), rateLimitError: () => ({ message: 'limited' }) }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => h.today }))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireSectionEdit: vi.fn(async (s: string) => (h.editSections[s] ? { ok: true } : { ok: false, error: 'Read-only access for your classification' })),
}))
vi.mock('@/lib/admin-rbac/access', async () => {
  const actual = await vi.importActual<typeof import('@/lib/admin-rbac/access')>('@/lib/admin-rbac/access')
  return {
    ...actual,
    getAdminAccess: vi.fn(async () => (h.signedIn ? {
      userId: h.userId, roles: h.isAdmin ? ['admin'] : ['supervisor'], isSuperAdmin: false, isDepartmentManager: false, isAdmin: h.isAdmin,
      classifications: ['hr'], managerClassifications: [],
      restrictions: new Set(Object.entries(h.editSections).filter(([, ok]) => !ok).map(([s]) => `hr:${s}:write`)),
    } : null)),
  }
})
vi.mock('@/lib/auth', () => ({
  requireAdmin: vi.fn(async () => { if (!h.isAdmin) throw new Error('Forbidden: admin role required') }),
  getAuthUser: vi.fn(async () => (h.signedIn ? { id: h.userId, email: null } : null)),
  // The strict variant (throws on a failed read, like the real one): a failed read must not read as "no employee" (#2096).
  findEmployeeIdForUserOrThrow: vi.fn(async () => { if (h.employeeReadFails) throw new Error('scope read failed: employee lookup'); return h.viewerEmployeeId }),
}))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({}) }))
vi.mock('@/lib/doc201/copy-status', () => ({ loadCopyStatus: vi.fn(async () => h.copyRows) }))

function makeAdmin() {
  return {
    from: (table: string) => {
      const q: any = {}
      q.select = () => q
      q.eq = () => q
      q.in = () => q
      q.maybeSingle = async () => ({
        data: table === 'employees' ? h.guard : table === 'doc201_hard_copy_receipts' ? h.ledgerRow
          : table === 'doc201_renewal_submissions' ? h.submission : null,
        error: null,
      })
      q.then = (resolve: (v: unknown) => unknown) => resolve({
        data: table === 'detachment_supervisors' ? h.assigned : table === 'dar_supervisor_coverage' ? h.coverage
          : table === 'doc201_renewal_submissions' ? [{ id: '33333333-3333-4333-8333-333333333333', submitted_at: '2026-11-06T02:00:00Z' }] : [],
        error: null,
      })
      return q
    },
    rpc: async (fn: string, args: any) => {
      h.rpcs.push({ fn, args })
      return h.rpcResults[fn] ?? { data: { status: 'ok', ledger_id: 9, promise_id: PID }, error: null, status: 200 }
    },
  }
}
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => makeAdmin() }))

import {
  carryToResubmission, getCollectDialogData, getHardCopySupervisorOptions, getPromiseDialogData, markOriginalCollected, recordHardCopyPromise,
  resolvePromiseMismatch, setSubmissionPromise, undoPromiseRow,
} from '@/lib/doc201/promise-actions'

beforeEach(() => {
  h.today = '2026-11-09'; h.userId = 'ffffffff-ffff-4fff-8fff-ffffffffffff'; h.signedIn = true; h.isAdmin = true
  h.editSections = { deployment: true, 'human-resources': true }
  h.viewerEmployeeId = 'e0000000-0000-4000-8000-000000000001'; h.employeeReadFails = false
  h.guard = { full_name: 'Juan Cruz', detachment_id: DET }
  h.assigned = []; h.coverage = []; h.ledgerRow = null; h.submission = { employee_id: GUARD }; h.copyRows = []
  h.rpcs = []; h.rpcResults = {}; h.revalidate.mockReset(); h.audit.mockReset()
})

const rpcOf = (fn: string) => h.rpcs.filter((r) => r.fn === fn)
const assignedRow = [{ employee_id: 'e0000000-0000-4000-8000-000000000001', employees: { status: 'active' } }]
const cov = (from: string, until: string, revoked: string | null = null, status = 'active') =>
  [{ covering_from: from, covering_until: until, revoked_at: revoked, employees: { status } }]

const collect = (over: Record<string, unknown> = {}) => ({
  employeeId: GUARD, docKey: 'nbi_clearance', handOverBy: '2026-11-16', lane: { kind: 'pending' as const, submissionId: SUB }, ...over,
})

describe('markOriginalCollected — who may', () => {
  it('an assigned supervisor records a collected mark: promiser = the signed-in user, kind collected, pending lane, audited, revalidated', async () => {
    h.assigned = assignedRow
    const res = await markOriginalCollected(collect())
    expect(res).toEqual({ ok: true, data: { ledgerId: 9, promiseId: PID } })
    expect(rpcOf('doc201_record_hard_copy_promise')[0].args).toMatchObject({
      p_kind: 'collected', p_promised_by: '2026-11-16', p_promiser_role: 'supervisor', p_promiser_user_id: h.userId, p_promiser_employee_id: null,
      p_expected_generation: null, p_for_submission_id: SUB, p_actor: h.userId, p_today: '2026-11-09',
    })
    expect(h.audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'doc201.hard_copy.collected' }))
    expect(h.revalidate).toHaveBeenCalled()
  })

  it('the current lane passes the generation, not a submission', async () => {
    h.assigned = assignedRow
    await markOriginalCollected(collect({ lane: { kind: 'current', expectedGeneration: GEN } }))
    expect(rpcOf('doc201_record_hard_copy_promise')[0].args).toMatchObject({ p_expected_generation: GEN, p_for_submission_id: null })
  })

  it('a supervisor of ANOTHER detachment (no assignment, no coverage here) is refused before any write', async () => {
    expect(await markOriginalCollected(collect())).toEqual({ error: NO_PERMISSION })
    expect(h.rpcs).toHaveLength(0)
  })

  it('a signed-in user with no employee row is refused', async () => {
    h.assigned = assignedRow; h.viewerEmployeeId = null
    expect(await markOriginalCollected(collect())).toEqual({ error: NO_PERMISSION })
    expect(h.rpcs).toHaveLength(0)
  })

  // #2096: a failed employees read is "try again" (uncertain), never the permanent permission refusal.
  it('a failed employee-link read is "try again", not a permission refusal, and writes nothing', async () => {
    h.assigned = assignedRow; h.employeeReadFails = true
    expect(await markOriginalCollected(collect())).toEqual({ error: 'Could not record the mark — try again. It may already be recorded.', uncertain: true })
    expect(h.rpcs).toHaveLength(0)
  })
  it('a guard with no detachment cannot be marked', async () => {
    h.assigned = assignedRow; h.guard = { full_name: 'X', detachment_id: null }
    expect(await markOriginalCollected(collect())).toEqual({ error: NO_PERMISSION })
  })

  it('signed out is refused', async () => {
    h.signedIn = false
    expect(await markOriginalCollected(collect())).toEqual({ error: 'Not signed in' })
  })

  describe('coverage window (PHT, inclusive ends)', () => {
    it.each([
      ['start day', '2026-11-09', '2026-11-12', null, true],
      ['mid window', '2026-11-05', '2026-11-12', null, true],
      ['end day', '2026-11-05', '2026-11-09', null, true],
      ['the day AFTER the end', '2026-11-05', '2026-11-08', null, false],
      ['the day BEFORE the start', '2026-11-10', '2026-11-12', null, false],
      ['revoked coverage', '2026-11-05', '2026-11-12', '2026-11-08T01:00:00Z', false],
    ])('%s -> %s', async (_n, from, until, revoked, allowed) => {
      h.coverage = cov(from, until, revoked)
      const res = await markOriginalCollected(collect())
      if (allowed) expect('ok' in res).toBe(true)
      else { expect(res).toEqual({ error: NO_PERMISSION }); expect(h.rpcs).toHaveLength(0) }
    })

    it('covering supervisor who is permanently out is refused', async () => {
      h.coverage = cov('2026-11-05', '2026-11-12', null, 'resigned')
      expect(await markOriginalCollected(collect())).toEqual({ error: NO_PERMISSION })
    })

    it('the window is judged on the server PHT day: just after PHT midnight the last coverage day is over', async () => {
      h.coverage = cov('2026-11-05', '2026-11-09')
      h.today = '2026-11-10'
      expect(await markOriginalCollected(collect())).toEqual({ error: NO_PERMISSION })
    })
  })

  describe('hand-over date bounds vs the server day', () => {
    beforeEach(() => { h.assigned = assignedRow })
    it.each([
      ['today', '2026-11-09', true], ['today + 30', '2026-12-09', true],
      ['yesterday', '2026-11-08', false], ['today + 31', '2026-12-10', false], ['calendar-impossible', '2026-02-30', false], ['junk', 'soon', false],
    ])('%s', async (_n, d, ok) => {
      const res = await markOriginalCollected(collect({ handOverBy: d }))
      expect('ok' in res).toBe(ok)
      if (!ok) expect(h.rpcs).toHaveLength(0)
    })
    it('PHT midnight: at 2026-11-10 PHT, 9 Nov is the past and 10 Nov is today', async () => {
      h.today = '2026-11-10'
      expect('error' in (await markOriginalCollected(collect({ handOverBy: '2026-11-09' })))).toBe(true)
      expect('ok' in (await markOriginalCollected(collect({ handOverBy: '2026-11-10' })))).toBe(true)
    })
  })

  it('rejects a malformed lane and bad ids before the gate reads anything', async () => {
    h.assigned = assignedRow
    expect('error' in (await markOriginalCollected(collect({ lane: {} })))).toBe(true)
    expect('error' in (await markOriginalCollected(collect({ lane: { kind: 'pending', submissionId: 'nope' } })))).toBe(true)
    expect('error' in (await markOriginalCollected(collect({ employeeId: 'x' })))).toBe(true)
    expect('error' in (await markOriginalCollected(collect({ docKey: 'security_license' })))).toBe(true)
    expect(h.rpcs).toHaveLength(0)
  })

  it.each([
    [{ status: 'stale' }, 'This document changed since you opened it — refreshed', true],
    [{ status: 'not_pending' }, 'That renewal is no longer pending — refreshed', true],
    [{ status: 'forbidden_promiser', reason: 'collected_needs_a_supervisor' }, "Only an assigned or covering supervisor of this guard's detachment can mark the original as collected.", undefined],
    [{ status: 'invalid', reason: 'promise_window' }, 'The hand-in date must be between today and 30 days from today.', undefined],
  ])('maps writer %j', async (writer, message, stale) => {
    h.assigned = assignedRow
    h.rpcResults.doc201_record_hard_copy_promise = { data: writer, error: null, status: 200 }
    const res = await markOriginalCollected(collect())
    expect(res).toEqual({ error: message, ...(stale ? { stale: true } : {}) })
    expect(h.audit).not.toHaveBeenCalled()
    expect(h.revalidate).not.toHaveBeenCalled()
  })

  it('a thrown RPC is the fixed uncertain sentence, never the exception text', async () => {
    h.assigned = assignedRow
    const admin = await import('@/lib/supabase/admin')
    vi.spyOn(admin, 'createAdminClient').mockImplementationOnce(() => { throw new Error('secret db detail') })
    const res = await markOriginalCollected(collect())
    expect(res).toEqual({ error: 'Could not record the mark — try again. It may already be recorded.', uncertain: true })
  })
})

const record = (over: Record<string, unknown> = {}) => ({
  employeeId: GUARD, docKey: 'nbi_clearance', promisedBy: '2026-11-16', promiser: { role: 'guard' as const },
  lane: { kind: 'current' as const, expectedGeneration: GEN }, ...over,
})

describe('recordHardCopyPromise (HR on behalf)', () => {
  it('an admin WITHOUT edit rights on either section is refused before anything runs', async () => {
    h.editSections = { deployment: false, 'human-resources': false }
    expect(await recordHardCopyPromise(record())).toEqual({ error: 'Read-only access for your classification' })
    expect(h.rpcs).toHaveLength(0)
  })
  it('a non-admin (a supervisor) throws at requireAdmin and reaches nothing', async () => {
    h.isAdmin = false
    await expect(recordHardCopyPromise(record())).rejects.toThrow('Forbidden')
    expect(h.rpcs).toHaveLength(0)
  })
  it('edit rights on ONE of the two sections is enough', async () => {
    h.editSections = { deployment: false, 'human-resources': true }
    expect('ok' in (await recordHardCopyPromise(record()))).toBe(true)
  })

  it('promiser = the record guard: the employee id, no user id; will_submit; current lane passes the generation CAS', async () => {
    await recordHardCopyPromise(record())
    expect(rpcOf('doc201_record_hard_copy_promise')[0].args).toMatchObject({
      p_kind: 'will_submit', p_promiser_role: 'guard', p_promiser_employee_id: GUARD, p_promiser_user_id: null,
      p_expected_generation: GEN, p_for_submission_id: null, p_actor: h.userId,
    })
  })
  it('promiser = a picked supervisor: their user id (the writer validates assigned / covering)', async () => {
    await recordHardCopyPromise(record({ promiser: { role: 'supervisor', userId: SUP_USER } }))
    expect(rpcOf('doc201_record_hard_copy_promise')[0].args).toMatchObject({ p_promiser_role: 'supervisor', p_promiser_user_id: SUP_USER, p_promiser_employee_id: null })
  })
  it('promiser = HR is always the session user, never a client-sent id', async () => {
    await recordHardCopyPromise(record({ promiser: { role: 'hr', userId: OTHER_USER } }))
    expect(rpcOf('doc201_record_hard_copy_promise')[0].args).toMatchObject({ p_promiser_role: 'hr', p_promiser_user_id: h.userId })
  })
  it('the pending lane passes the submission and no generation', async () => {
    await recordHardCopyPromise(record({ lane: { kind: 'pending', submissionId: SUB } }))
    expect(rpcOf('doc201_record_hard_copy_promise')[0].args).toMatchObject({ p_expected_generation: null, p_for_submission_id: SUB })
  })
  it('a retry id is passed for idempotency; a bad one is refused', async () => {
    await recordHardCopyPromise(record({ promiseId: PID }))
    expect(rpcOf('doc201_record_hard_copy_promise')[0].args.p_promise_id).toBe(PID)
    expect('error' in (await recordHardCopyPromise(record({ promiseId: 'nope' })))).toBe(true)
  })
  it('date bounds vs the server day (incl. PHT midnight) are enforced before the writer', async () => {
    expect('error' in (await recordHardCopyPromise(record({ promisedBy: '2026-11-08' })))).toBe(true)
    expect('error' in (await recordHardCopyPromise(record({ promisedBy: '2026-12-10' })))).toBe(true)
    expect(h.rpcs).toHaveLength(0)
    h.today = '2026-11-10'
    expect('error' in (await recordHardCopyPromise(record({ promisedBy: '2026-11-09' })))).toBe(true)
    expect('ok' in (await recordHardCopyPromise(record({ promisedBy: '2026-11-10' })))).toBe(true)
  })
  it('maps forbidden_promiser and stale; audits only successes', async () => {
    h.rpcResults.doc201_record_hard_copy_promise = { data: { status: 'forbidden_promiser', reason: 'not_a_supervisor_of_the_detachment' }, error: null, status: 200 }
    expect(await recordHardCopyPromise(record({ promiser: { role: 'supervisor', userId: SUP_USER } })))
      .toEqual({ error: 'That person cannot be recorded as setting the due date for this guard.' })
    h.rpcResults.doc201_record_hard_copy_promise = { data: { status: 'stale' }, error: null, status: 200 }
    expect(await recordHardCopyPromise(record())).toEqual({ error: 'This document changed since you opened it — refreshed', stale: true })
    expect(h.audit).not.toHaveBeenCalled()
    h.rpcResults.doc201_record_hard_copy_promise = { data: { status: 'ok', ledger_id: 4, promise_id: PID, already: true }, error: null, status: 200 }
    expect(await recordHardCopyPromise(record())).toEqual({ ok: true, data: { ledgerId: 4, promiseId: PID, already: true } })
    expect(h.audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'doc201.hard_copy.promised', metadata: expect.objectContaining({ lane: 'current' }) }))
  })
})

describe('setSubmissionPromise (pending Renewals row)', () => {
  it('sets: the guard promiser is the SUBMISSION\'s guard, will_submit', async () => {
    const res = await setSubmissionPromise({ submissionId: SUB, promisedBy: '2026-11-20', promiser: { role: 'guard' } })
    expect('ok' in res).toBe(true)
    expect(rpcOf('doc201_set_submission_promise')[0].args).toMatchObject({
      p_submission_id: SUB, p_kind: 'will_submit', p_promised_by: '2026-11-20', p_promiser_role: 'guard', p_promiser_employee_id: GUARD, p_promiser_user_id: null,
    })
    expect(h.audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'doc201.hard_copy.promise_set' }))
  })
  // Accountable = promiser: no promiser named = a date-only change; the role and ids are read from the stored row, never from the client.
  it.each([
    ['supervisor', { hard_copy_promiser_role: 'supervisor', hard_copy_promiser_employee_id: null, hard_copy_promiser_user_id: SUP_USER },
      { p_promiser_role: 'supervisor', p_promiser_employee_id: null, p_promiser_user_id: SUP_USER }],
    ['hr (the HR who promised, not the editor)', { hard_copy_promiser_role: 'hr', hard_copy_promiser_employee_id: null, hard_copy_promiser_user_id: OTHER_USER },
      { p_promiser_role: 'hr', p_promiser_employee_id: null, p_promiser_user_id: OTHER_USER }],
    ['guard', { hard_copy_promiser_role: 'guard', hard_copy_promiser_employee_id: GUARD, hard_copy_promiser_user_id: null },
      { p_promiser_role: 'guard', p_promiser_employee_id: GUARD, p_promiser_user_id: null }],
  ])('a date-only change keeps the stored %s promiser', async (_n, stored, expected) => {
    h.submission = { employee_id: GUARD, ...stored }
    const res = await setSubmissionPromise({ submissionId: SUB, promisedBy: '2026-11-20' })
    expect('ok' in res).toBe(true)
    expect(rpcOf('doc201_set_submission_promise')[0].args).toMatchObject({ p_kind: 'will_submit', p_promised_by: '2026-11-20', p_actor: h.userId, ...expected })
    expect(h.audit).toHaveBeenCalledWith(expect.objectContaining({ metadata: expect.objectContaining({ promiser_role: expected.p_promiser_role }) }))
  })
  it('R1-B3: a date-only change of a COLLECTED mark keeps kind collected (custody stays with the supervisor)', async () => {
    h.submission = { employee_id: GUARD, hard_copy_promise_kind: 'collected', hard_copy_promiser_role: 'supervisor', hard_copy_promiser_employee_id: null, hard_copy_promiser_user_id: SUP_USER }
    const res = await setSubmissionPromise({ submissionId: SUB, promisedBy: '2026-11-20' })
    expect('ok' in res).toBe(true)
    expect(rpcOf('doc201_set_submission_promise')[0].args).toMatchObject({
      p_kind: 'collected', p_promised_by: '2026-11-20', p_promiser_role: 'supervisor', p_promiser_user_id: SUP_USER,
    })
  })
  it('a plain will_submit promise stays will_submit on a date change; a promiser named explicitly never inherits collected', async () => {
    h.submission = { employee_id: GUARD, hard_copy_promise_kind: 'will_submit', hard_copy_promiser_role: 'supervisor', hard_copy_promiser_employee_id: null, hard_copy_promiser_user_id: SUP_USER }
    await setSubmissionPromise({ submissionId: SUB, promisedBy: '2026-11-20' })
    h.submission = { employee_id: GUARD, hard_copy_promise_kind: 'collected', hard_copy_promiser_role: 'supervisor', hard_copy_promiser_employee_id: null, hard_copy_promiser_user_id: SUP_USER }
    await setSubmissionPromise({ submissionId: SUB, promisedBy: '2026-11-20', promiser: { role: 'hr' } })
    expect(rpcOf('doc201_set_submission_promise').map((c) => c.args.p_kind)).toEqual(['will_submit', 'will_submit'])
  })
  it('without a stored promiser (a NEW promise) and none named it asks who promised, and writes nothing', async () => {
    h.submission = { employee_id: GUARD, hard_copy_promiser_role: null, hard_copy_promiser_employee_id: null, hard_copy_promiser_user_id: null }
    expect(await setSubmissionPromise({ submissionId: SUB, promisedBy: '2026-11-20' })).toEqual({ error: 'Pick who set the due date.' })
    expect(h.rpcs).toHaveLength(0)
  })
  it('a stored supervisor promise with no user id is not guessed at', async () => {
    h.submission = { employee_id: GUARD, hard_copy_promiser_role: 'supervisor', hard_copy_promiser_employee_id: null, hard_copy_promiser_user_id: null }
    expect(await setSubmissionPromise({ submissionId: SUB, promisedBy: '2026-11-20' })).toEqual({ error: 'Pick who set the due date.' })
    expect(h.rpcs).toHaveLength(0)
  })
  it('naming a promiser explicitly still replaces the stored one', async () => {
    h.submission = { employee_id: GUARD, hard_copy_promiser_role: 'supervisor', hard_copy_promiser_employee_id: null, hard_copy_promiser_user_id: SUP_USER }
    await setSubmissionPromise({ submissionId: SUB, promisedBy: '2026-11-20', promiser: { role: 'hr' } })
    expect(rpcOf('doc201_set_submission_promise')[0].args).toMatchObject({ p_promiser_role: 'hr', p_promiser_user_id: h.userId })
  })
  it('clears with a null date: kind / date / promiser all null, audited as cleared', async () => {
    h.rpcResults.doc201_set_submission_promise = { data: { status: 'ok', promise_id: null, cleared: true }, error: null, status: 200 }
    const res = await setSubmissionPromise({ submissionId: SUB, promisedBy: null })
    expect(res).toEqual({ ok: true, data: { ledgerId: null, promiseId: null, cleared: true } })
    expect(rpcOf('doc201_set_submission_promise')[0].args).toMatchObject({ p_kind: null, p_promised_by: null, p_promiser_role: null })
    expect(h.audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'doc201.hard_copy.promise_cleared' }))
  })
  it('admin without the section is refused; a decided submission is stale', async () => {
    h.rpcResults.doc201_set_submission_promise = { data: { status: 'not_pending' }, error: null, status: 200 }
    expect(await setSubmissionPromise({ submissionId: SUB, promisedBy: '2026-11-20', promiser: { role: 'hr' } }))
      .toEqual({ error: 'That renewal is no longer pending — refreshed', stale: true })
    h.editSections = { deployment: false, 'human-resources': false }
    h.rpcs = []
    expect('error' in (await setSubmissionPromise({ submissionId: SUB, promisedBy: null }))).toBe(true)
    expect(h.rpcs).toHaveLength(0)
  })
  it('a past or too-far date is refused before the writer', async () => {
    expect('error' in (await setSubmissionPromise({ submissionId: SUB, promisedBy: '2026-11-01', promiser: { role: 'guard' } }))).toBe(true)
    expect(h.rpcs).toHaveLength(0)
  })
})

describe('undoPromiseRow', () => {
  const row = (over: Record<string, unknown> = {}) => ({ id: 12, action: 'promised', employee_id: GUARD, doc_key: 'nbi_clearance', promise_kind: 'collected', recorded_by: SUP_USER, for_submission_id: null, ...over })

  it('HR may undo any promise or collected mark', async () => {
    h.ledgerRow = row({ promise_kind: 'will_submit', recorded_by: OTHER_USER })
    expect('ok' in (await undoPromiseRow(12))).toBe(true)
    expect(rpcOf('doc201_clear_hard_copy_row')[0].args).toEqual({ p_clears_id: 12, p_actor: h.userId })
    expect(h.audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'doc201.hard_copy.promise_undone', metadata: expect.objectContaining({ by: 'hr' }) }))
  })
  it('the supervisor who marked the original collected may undo their own mark', async () => {
    h.isAdmin = false; h.userId = SUP_USER; h.ledgerRow = row()
    expect('ok' in (await undoPromiseRow(12))).toBe(true)
    expect(h.audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'doc201.hard_copy.collected_undone', metadata: expect.objectContaining({ by: 'supervisor' }) }))
  })
  it("another supervisor cannot undo someone else's mark", async () => {
    h.isAdmin = false; h.userId = OTHER_USER; h.ledgerRow = row()
    expect(await undoPromiseRow(12)).toEqual({ error: NO_PERMISSION })
    expect(h.rpcs).toHaveLength(0)
  })
  it('a supervisor cannot undo a promise that is not a collected mark, even their own recording', async () => {
    h.isAdmin = false; h.userId = SUP_USER; h.ledgerRow = row({ promise_kind: 'will_submit' })
    expect(await undoPromiseRow(12)).toEqual({ error: NO_PERMISSION })
  })
  it('an admin without document-edit rights is not HR here and is refused', async () => {
    h.editSections = { deployment: false, 'human-resources': false }; h.userId = OTHER_USER; h.ledgerRow = row()
    expect(await undoPromiseRow(12)).toEqual({ error: NO_PERMISSION })
    expect(h.rpcs).toHaveLength(0)
  })
  it('a receipt row (not a promise) is never cleared here', async () => {
    h.ledgerRow = row({ action: 'received' })
    expect(await undoPromiseRow(12)).toEqual({ error: 'That mark no longer exists — refreshed', stale: true })
    expect(h.rpcs).toHaveLength(0)
  })
  it('signed out is refused', async () => {
    h.signedIn = false
    expect(await undoPromiseRow(12)).toEqual({ error: 'Not signed in' })
  })
})

describe('resolvePromiseMismatch (Keep / Cancel)', () => {
  beforeEach(() => { h.ledgerRow = { employee_id: GUARD } })
  it.each([['keep', 'doc201.hard_copy.mismatch_kept'], ['cancel', 'doc201.hard_copy.mismatch_cancelled']] as const)('%s', async (decision, audit) => {
    const res = await resolvePromiseMismatch(12, decision)
    expect('ok' in res).toBe(true)
    expect(rpcOf('doc201_resolve_promise_mismatch')[0].args).toEqual({ p_row_id: 12, p_decision: decision, p_actor: h.userId })
    expect(h.audit).toHaveBeenCalledWith(expect.objectContaining({ action: audit }))
    expect(h.revalidate).toHaveBeenCalled()
  })
  it('an admin without edit rights is refused', async () => {
    h.editSections = { deployment: false, 'human-resources': false }
    expect(await resolvePromiseMismatch(12, 'keep')).toEqual({ error: 'Read-only access for your classification' })
    expect(h.rpcs).toHaveLength(0)
  })
  it('the opposite decision after a resolution says what was decided; nothing is audited', async () => {
    h.rpcResults.doc201_resolve_promise_mismatch = { data: { status: 'already_resolved', resolution: 'keep' }, error: null, status: 200 }
    expect(await resolvePromiseMismatch(12, 'cancel')).toEqual({ error: 'This due date was already kept — refreshed', alreadyResolved: 'keep' })
    expect(h.audit).not.toHaveBeenCalled()
  })
  it('not_a_mismatch and stale are refreshed hints; bad input never reaches the writer', async () => {
    h.rpcResults.doc201_resolve_promise_mismatch = { data: { status: 'invalid', reason: 'not_a_mismatch' }, error: null, status: 200 }
    expect(await resolvePromiseMismatch(12, 'keep')).toEqual({ error: 'This due date no longer needs a decision — refreshed', stale: true })
    h.rpcs = []
    expect('error' in (await resolvePromiseMismatch(0, 'keep'))).toBe(true)
    expect('error' in (await resolvePromiseMismatch(12, 'maybe' as never))).toBe(true)
    expect(h.rpcs).toHaveLength(0)
  })
})

describe('carryToResubmission', () => {
  it('carries and audits; counts come back as numbers', async () => {
    h.rpcResults.doc201_carry_to_resubmission = { data: { status: 'ok', carried: '2', materialised: 1 }, error: null, status: 200 }
    expect(await carryToResubmission(SUB, SUB2)).toEqual({ ok: true, data: { carried: 2, materialised: 1 } })
    expect(rpcOf('doc201_carry_to_resubmission')[0].args).toEqual({ p_old_submission_id: SUB, p_new_submission_id: SUB2, p_actor: h.userId })
    expect(h.audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'doc201.hard_copy.carried', resourceId: SUB2 }))
  })
  it.each([
    ['not_pending', 'The new renewal is no longer pending — refreshed', true],
    ['old_not_cancelled', 'The earlier renewal is not rejected or withdrawn any more — refreshed', true],
    ['different_document', 'The two renewals are for different documents.', undefined],
    ['not_found', 'That renewal no longer exists — refreshed', true],
  ])('maps %s', async (status, message, stale) => {
    h.rpcResults.doc201_carry_to_resubmission = { data: { status }, error: null, status: 200 }
    expect(await carryToResubmission(SUB, SUB2)).toEqual({ error: message, ...(stale ? { stale: true } : {}) })
    expect(h.audit).not.toHaveBeenCalled()
  })
  it('gate and input checks', async () => {
    h.editSections = { deployment: false, 'human-resources': false }
    expect(await carryToResubmission(SUB, SUB2)).toEqual({ error: 'Read-only access for your classification' })
    h.editSections = { deployment: true, 'human-resources': true }
    expect('error' in (await carryToResubmission(SUB, SUB))).toBe(true)
    expect('error' in (await carryToResubmission('x', SUB2))).toBe(true)
    expect(h.rpcs).toHaveLength(0)
  })
})

describe('dialog data: lane default and promiser options', () => {
  const rows = (pending: boolean) => [
    { lane: 'current', lane_state: 'active', generation: GEN, expiry_date: '2026-03-01', submission_id: null, doc_key: 'nbi_clearance' },
    ...(pending ? [{ lane: 'pending', lane_state: 'active', generation: null, expiry_date: null, submission_id: SUB, doc_key: 'nbi_clearance' }] : []),
    { lane: 'current', lane_state: 'active', generation: GEN, expiry_date: '2027-01-01', submission_id: null, doc_key: 'other_doc' },
  ]

  it('HR: with a pending renewal the dialog DEFAULTS to the pending lane and the current lane stays selectable', async () => {
    h.copyRows = rows(true)
    const res = await getPromiseDialogData(GUARD, 'nbi_clearance') as any
    expect(res.data.today).toBe('2026-11-09')
    expect(res.data.lanes.map((l: any) => l.lane)).toEqual(['pending', 'current'])
    expect(res.data.lanes[0].label).toBe('For the renewal submitted Nov 6, 2026 — pending')
    expect(res.data.lanes[1].label).toBe('For the current document — expires Mar 1, 2026')
    expect(res.data.lanes[0].target).toEqual({ kind: 'pending', submissionId: SUB })
  })
  it('HR: no pending renewal -> only the current lane; the other documents are not offered', async () => {
    h.copyRows = rows(false)
    const res = await getPromiseDialogData(GUARD, 'nbi_clearance') as any
    expect(res.data.lanes).toHaveLength(1)
    expect(res.data.lanes[0].lane).toBe('current')
  })
  it('HR: promiser options = the guard plus supervisors assigned or covering TODAY only', async () => {
    h.copyRows = rows(false)
    h.assigned = [{ employees: { full_name: 'Sup A', user_id: SUP_USER, status: 'active' } }]
    h.coverage = [
      { covering_from: '2026-11-01', covering_until: '2026-11-09', revoked_at: null, employees: { full_name: 'Cov B', user_id: OTHER_USER, status: 'active' } },
      { covering_from: '2026-11-01', covering_until: '2026-11-08', revoked_at: null, employees: { full_name: 'Cov Ended', user_id: 'x', status: 'active' } },
      { covering_from: '2026-11-01', covering_until: '2026-11-30', revoked_at: '2026-11-05T00:00:00Z', employees: { full_name: 'Cov Revoked', user_id: 'y', status: 'active' } },
    ]
    const res = await getPromiseDialogData(GUARD, 'nbi_clearance') as any
    expect(res.data.promisers.map((p: any) => p.label)).toEqual(['Juan Cruz (guard)', 'Sup A (supervisor)', 'Cov B (covering)'])
  })
  it('supervisor: a failed employee-link read on the collect dialog is "reload and try again", not a permission refusal', async () => {
    h.copyRows = rows(true); h.assigned = assignedRow; h.employeeReadFails = true
    expect(await getCollectDialogData(GUARD, 'nbi_clearance')).toEqual({ error: "Couldn't load the form — reload and try again." })
  })
  it('HR dialog data needs the document-edit gate', async () => {
    h.editSections = { deployment: false, 'human-resources': false }
    expect('error' in (await getPromiseDialogData(GUARD, 'nbi_clearance'))).toBe(true)
  })
  it('supervisor: collect dialog data is gated by standing and defaults to the pending lane', async () => {
    h.copyRows = rows(true)
    expect(await getCollectDialogData(GUARD, 'nbi_clearance')).toEqual({ error: NO_PERMISSION })
    h.assigned = assignedRow
    const res = await getCollectDialogData(GUARD, 'nbi_clearance') as any
    expect(res.data.lanes[0].lane).toBe('pending')
    expect(res.data.promisers).toEqual([])
  })
})

describe('HR records "original collected" on a supervisor\'s behalf (R7-2)', () => {
  const SUP = [{ employees: { full_name: 'Sup A', user_id: SUP_USER, status: 'active' } }]
  const onBehalf = (over: Record<string, unknown> = {}) => collect({ onBehalfOfUserId: SUP_USER, ...over })

  it('the promiser is the picked supervisor, recorded_by (p_actor) is HR, audited as on_behalf', async () => {
    h.assigned = SUP
    const res = await markOriginalCollected(onBehalf())
    expect('ok' in res).toBe(true)
    expect(rpcOf('doc201_record_hard_copy_promise')[0].args).toMatchObject({
      p_kind: 'collected', p_promiser_role: 'supervisor', p_promiser_user_id: SUP_USER, p_promiser_employee_id: null, p_actor: h.userId,
    })
    expect(h.audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'doc201.hard_copy.collected', metadata: expect.objectContaining({ on_behalf: true }) }))
  })
  it('a person the picker would not offer (not assigned / covering today) is refused before any write', async () => {
    h.assigned = []
    expect(await markOriginalCollected(onBehalf())).toEqual({ error: 'That person cannot be recorded as the supervisor for this guard.' })
    expect(rpcOf('doc201_record_hard_copy_promise')).toHaveLength(0)
  })
  it('an empty or malformed supervisor id asks HR to pick one', async () => {
    h.assigned = SUP
    expect(await markOriginalCollected(onBehalf({ onBehalfOfUserId: '' }))).toEqual({ error: 'Pick the supervisor who collected it.' })
    expect(await markOriginalCollected(onBehalf({ onBehalfOfUserId: 'nope' }))).toEqual({ error: 'Pick the supervisor who collected it.' })
  })
  it('a non-HR caller cannot use the on-behalf path, even as an assigned supervisor', async () => {
    h.isAdmin = false; h.assigned = assignedRow.concat(SUP as any)
    expect(await markOriginalCollected(onBehalf())).toEqual({ error: NO_PERMISSION })
    expect(rpcOf('doc201_record_hard_copy_promise')).toHaveLength(0)
  })
  it('HR without the edit section is denied', async () => {
    h.editSections = { deployment: false, 'human-resources': false }; h.assigned = SUP
    expect(await markOriginalCollected(onBehalf())).toEqual({ error: NO_PERMISSION })
  })
  it('dialog data on behalf: HR gets the supervisors only (no guard option); a non-HR caller is denied', async () => {
    h.assigned = SUP
    h.copyRows = [{ lane: 'current', lane_state: 'active', generation: GEN, expiry_date: '2026-03-01', submission_id: null, doc_key: 'nbi_clearance' }]
    const res = await getCollectDialogData(GUARD, 'nbi_clearance', true) as any
    expect(res.data.promisers.map((p: any) => p.label)).toEqual(['Sup A (supervisor)'])
    h.isAdmin = false
    expect(await getCollectDialogData(GUARD, 'nbi_clearance', true)).toEqual({ error: NO_PERMISSION })
  })
  it('getHardCopySupervisorOptions: HR gets assigned / covering supervisors; without the gate it errors', async () => {
    h.assigned = SUP
    const ok = await getHardCopySupervisorOptions(GUARD) as any
    expect(ok.data.map((o: any) => o.userId)).toEqual([SUP_USER])
    h.editSections = { deployment: false, 'human-resources': false }
    expect('error' in (await getHardCopySupervisorOptions(GUARD))).toBe(true)
  })
})

describe('revalidation — every copy action repaints the same page set', () => {
  const ALL = [
    `/dashboard/admin/human-resources/employees/${GUARD}`,
    '/dashboard/admin/deployment/expiring-files',
    '/dashboard/supervisors-portal/expiring-files',
    '/dashboard/documents',
  ]
  const pages = () => h.revalidate.mock.calls.map((c) => c[0])

  it.each([
    ['recordHardCopyPromise', async () => { await recordHardCopyPromise(record()) }],
    ['setSubmissionPromise', async () => { await setSubmissionPromise({ submissionId: SUB, promisedBy: '2026-11-20', promiser: { role: 'guard' } }) }],
    ['markOriginalCollected', async () => { h.assigned = assignedRow; await markOriginalCollected(collect()) }],
    ['undoPromiseRow', async () => {
      h.ledgerRow = { id: 12, action: 'promised', employee_id: GUARD, doc_key: 'nbi_clearance', promise_kind: 'will_submit', recorded_by: OTHER_USER, for_submission_id: null }
      await undoPromiseRow(12)
    }],
    ['resolvePromiseMismatch', async () => { h.ledgerRow = { employee_id: GUARD }; await resolvePromiseMismatch(12, 'keep') }],
    ['carryToResubmission', async () => {
      h.rpcResults.doc201_carry_to_resubmission = { data: { status: 'ok', carried: 1, materialised: 0 }, error: null, status: 200 }
      await carryToResubmission(SUB, SUB2)
    }],
  ])('%s revalidates the HR profile, both expiring-files lists and the guard documents page, once each', async (_name, run) => {
    await run()
    expect(pages()).toEqual(ALL)
  })

  it('carry still repaints the two list pages when the guard lookup fails', async () => {
    h.submission = null
    h.rpcResults.doc201_carry_to_resubmission = { data: { status: 'ok', carried: 1, materialised: 0 }, error: null, status: 200 }
    await carryToResubmission(SUB, SUB2)
    expect(pages()).toEqual(['/dashboard/admin/deployment/expiring-files', '/dashboard/supervisors-portal/expiring-files'])
  })
})
