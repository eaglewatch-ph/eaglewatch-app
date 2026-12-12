import { beforeEach, describe, expect, it, vi } from 'vitest'

// AWOL notice actions must NOT revalidatePath: every caller router.refresh()es
// (or location.reload()s) on success, and a revalidatePath in an action makes
// its response carry a second full render of the route. Each test drives the
// SUCCESS path with real positive counts (the bulk actions used to revalidate
// only when count > 0) and asserts the ok result, so a never-reached success
// can't pass vacuously.

const mocks = vi.hoisted(() => ({
  revalidatePath: vi.fn(),
  submitMovement: vi.fn(async (_fd: FormData, _opts?: unknown) => ({ ok: true, id: 'mv-1' })),
  single: {} as Record<string, unknown>,
  list: {} as Record<string, unknown[]>,
}))

vi.mock('next/cache', () => ({ revalidatePath: mocks.revalidatePath }))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireAdminSectionEdit: vi.fn(async () => ({ ok: true, access: { userId: 'b4d5b4d5-0000-4000-8000-0000000000a1' } })),
}))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: vi.fn(), canViewSection: vi.fn(() => true) }))
vi.mock('@/lib/auth', () => ({ requireUser: vi.fn(async () => ({ id: 'admin-1' })) }))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: vi.fn(async () => ({ allowed: true })),
  rateLimitError: vi.fn(() => new Error('rate')),
}))
vi.mock('@/lib/awol/settings', () => ({ getAwolSettings: vi.fn(async () => ({ dmcGatePolicy: 'strict' })) }))
vi.mock('@/lib/awol/sweep', () => ({
  computeGateForGuard: vi.fn(async () => ({ state: 'eligible', periodCode: null, dmcDocumentId: null, missingPeriods: [] })),
}))
vi.mock('@/lib/movements/submit', () => ({ submitMovement: mocks.submitMovement }))
vi.mock('@/lib/notifications/supervisor-notify', () => ({ notifySupervisors: vi.fn(async () => undefined) }))
vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: vi.fn(async () => undefined) }))
vi.mock('@/lib/awol/letter-generate', () => ({ generateAndStoreLetter: vi.fn() }))
vi.mock('@/lib/awol/discipline-link', () => ({
  createIasFromAwolCase: vi.fn(async () => ({ ok: true, iasId: 'ias-1', blotterCaseNo: 'B-1', alreadyExisted: false })),
}))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: vi.fn(async () => undefined),
  AUDIT_ACTIONS: new Proxy({}, { get: () => new Proxy({}, { get: () => 'x' }) }),
}))

// Chainable, thenable builder. `.maybeSingle()` resolves mocks.single[table];
// awaiting the chain resolves mocks.list[table] (count 1 so guarded updates match).
function makeClient() {
  return {
    auth: { getUser: async () => ({ data: { user: { id: 'admin-1' } } }) },
    rpc: async () => ({ data: mocks.list.__rpc ?? [], error: null }),
    storage: {
      from: () => ({
        upload: async () => ({ error: null }),
        remove: async () => ({ error: null }),
        createSignedUrl: async () => ({ data: { signedUrl: 'u' } }),
      }),
    },
    from(table: string) {
      const q: Record<string, unknown> = {}
      for (const m of ['select', 'update', 'insert', 'delete', 'eq', 'in', 'is', 'order', 'limit']) q[m] = () => q
      q.maybeSingle = async () => ({ data: mocks.single[table] ?? null, error: null })
      q.then = (resolve: (v: unknown) => unknown) =>
        resolve({ data: mocks.list[table] ?? [], error: null, count: 1 })
      return q
    },
  }
}
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => makeClient() }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => makeClient(), createAdminClientAs: () => makeClient() }))

import { todayPHT } from '@/lib/datetime/pht'
import * as actions from '@/app/dashboard/admin/deployment/awol-notices/actions'

const CASE = {
  id: 'c1', employee_id: 'e1', detachment_id: 'd1', hold_state: 'eligible',
  confirmed_at: null, closed_at: null, last_duty_date: null,
  created_at: new Date(Date.now() - 2 * 86400_000).toISOString(),
  employees: { full_name: 'G', guard_code: 'G1', status: 'active' },
}
const confirmedCase = { ...CASE, confirmed_at: '2026-09-01T00:00:00Z' }
const returnedNotice = (extra: Record<string, unknown> = {}) => ({
  id: 'n1', sequence: 1, case_id: 'c1', delivery_status: 'returned', returned_resolution: null,
  resolution_note: null, proof_path: 'p/x.pdf', awol_cases: { id: 'c1', employee_id: 'e1', closed_at: null, employees: { full_name: 'G' } },
  ...extra,
})

beforeEach(() => {
  mocks.revalidatePath.mockClear()
  mocks.submitMovement.mockClear()
  mocks.single = {}
  mocks.list = {}
})

type Case = [string, () => void, () => Promise<unknown>, (r: any) => void]
const cases: Case[] = [
  ['confirmAwolCase', () => { mocks.single.awol_cases = CASE },
    () => actions.confirmAwolCase({ caseId: 'c1', reason: 'plain' }), (r) => expect(r).toEqual({ ok: true })],
  ['bulkConfirmAwolCases', () => { mocks.list.awol_cases = [CASE] },
    () => actions.bulkConfirmAwolCases(['c1'], 'plain'), (r) => expect(r.data.confirmed).toBe(1)],
  ['bulkDismissAwolCandidates', () => { mocks.list.awol_cases = [CASE]; mocks.list.__rpc = [{ guard_id: 'e1', last_present: todayPHT() }] },
    () => actions.bulkDismissAwolCandidates(['c1']), (r) => expect(r.data.dismissed).toBe(1)],
  ['bulkQueueRemail', () => { mocks.single.awol_notices = returnedNotice() },
    () => actions.bulkQueueRemail(['n1']), (r) => expect(r.data.done).toBe(1)],
  ['bulkAcknowledgeReturned', () => { mocks.single.awol_notices = returnedNotice() },
    () => actions.bulkAcknowledgeReturned(['n1'], 'no better address'), (r) => expect(r.data.done).toBe(1)],
  ['clearConfirmedCase', () => { mocks.single.awol_cases = confirmedCase },
    () => actions.clearConfirmedCase({ caseId: 'c1', leaveType: 'on_sick_leave', startDate: '2026-09-01', endDate: '2026-09-05', reason: 'valid leave' }),
    (r) => expect(r).toEqual({ ok: true })],
  ['dismissAwolCandidate', () => { mocks.single.awol_cases = CASE },
    () => actions.dismissAwolCandidate('c1', 'resumed'), (r) => expect(r).toMatchObject({ ok: true })],
  ['uploadNoticeProof', () => { mocks.single.awol_notices = returnedNotice() },
    () => {
      const fd = new FormData()
      fd.set('noticeId', 'n1')
      fd.set('file', new File(['x'], 'p.pdf', { type: 'application/pdf' }))
      return actions.uploadNoticeProof(fd)
    }, (r) => expect(r).toMatchObject({ ok: true })],
  ['removeNoticeProof', () => { mocks.single.awol_notices = returnedNotice() },
    () => actions.removeNoticeProof('n1'), (r) => expect(r).toEqual({ ok: true })],
  ['queueNoticeRemail', () => { mocks.single.awol_notices = returnedNotice() },
    () => actions.queueNoticeRemail('n1'), (r) => expect(r).toEqual({ ok: true })],
  ['cancelNoticeRemail (active rider)', () => {
    mocks.single.awol_notices = returnedNotice({ returned_resolution: 'remail_queued' })
    mocks.single.awol_notice_remails = { id: 'r1', batch_id: null, requested_at: 't' }
  }, () => actions.cancelNoticeRemail('n1'), (r) => expect(r).toEqual({ ok: true })],
  ['cancelNoticeRemail (self-heal)', () => {
    mocks.single.awol_notices = returnedNotice({ returned_resolution: 'remail_queued' })
  }, () => actions.cancelNoticeRemail('n1'), (r) => expect(r).toEqual({ ok: true })],
  ['cancelNoticeRemail (desync)', () => {
    mocks.single.awol_notices = returnedNotice({ returned_resolution: 'remail_queued' })
    mocks.list.awol_notice_remails = [{ id: 'r1', remailed_at: '2026-09-02T00:00:00Z' }]
  }, () => actions.cancelNoticeRemail('n1'), (r) => expect(r).toEqual({ ok: true })],
  ['acknowledgeReturnedNotice', () => { mocks.single.awol_notices = returnedNotice() },
    () => actions.acknowledgeReturnedNotice('n1', 'no better address'), (r) => expect(r).toEqual({ ok: true })],
  ['repairRemailDesync', () => {
    mocks.single.awol_notices = returnedNotice({ returned_resolution: 'remail_queued' })
    mocks.list.awol_notice_remails = [{ id: 'r1', remailed_at: '2026-09-02T00:00:00Z' }]
  }, () => actions.repairRemailDesync('n1'), (r) => expect(r).toEqual({ ok: true })],
  ['setNoticeDelivery', () => { mocks.single.awol_notices = returnedNotice() },
    () => actions.setNoticeDelivery({ noticeId: 'n1', status: 'delivered' }), (r) => expect(r).toEqual({ ok: true })],
  ['updateGuardMailingAddress', () => {},
    () => actions.updateGuardMailingAddress({ employeeId: 'e1', address_street: '1 Main St' }), (r) => expect(r).toEqual({ ok: true })],
  ['updateCaseLastDutyDate', () => { mocks.single.awol_cases = CASE },
    () => actions.updateCaseLastDutyDate({ caseId: 'c1', lastDutyDate: '2026-01-01' }), (r) => expect(r).toEqual({ ok: true })],
  ['fileDisciplineCase', () => {},
    () => actions.fileDisciplineCase('c1'), (r) => expect(r).toMatchObject({ ok: true, iasId: 'ias-1' })],
]

describe('awol-notices actions — no revalidatePath (callers refresh)', () => {
  it.each(cases)('%s', async (_name, setup, run, check) => {
    setup()
    check(await run())
    expect(mocks.revalidatePath).not.toHaveBeenCalled()
  })
})

// submitMovement revalidates guard-movement + roster by default; these callers
// router.refresh() themselves, so it must be told to stay quiet.
describe('awol-notices actions — submitMovement revalidate:false', () => {
  const movementCases: Array<[string, () => void, () => Promise<unknown>]> = [
    ['confirmAwolCase', () => { mocks.single.awol_cases = CASE }, () => actions.confirmAwolCase({ caseId: 'c1', reason: 'plain' })],
    ['bulkConfirmAwolCases', () => { mocks.list.awol_cases = [CASE] }, () => actions.bulkConfirmAwolCases(['c1'], 'plain')],
    ['clearConfirmedCase', () => { mocks.single.awol_cases = confirmedCase },
      () => actions.clearConfirmedCase({ caseId: 'c1', leaveType: 'on_sick_leave', startDate: '2026-09-01', endDate: '2026-09-05', reason: 'valid leave' })],
  ]
  it.each(movementCases)('%s', async (_n, setup, run) => {
    setup()
    await run()
    expect(mocks.submitMovement).toHaveBeenCalledTimes(1)
    expect(mocks.submitMovement.mock.calls[0][1]).toMatchObject({ audience: 'admin', revalidate: false })
  })
})
