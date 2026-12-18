import { describe, it, expect, vi, beforeEach } from 'vitest'

// approveRenewal's already_current branch is ONE database transaction now (doc201_close_submission_already_current): the claim, the
// marker/stub clear and the carry of the submission's hard-copy rows. The app only maps the result.
const mocks = vi.hoisted(() => ({
  sub: { current: null as any },
  rec: { current: null as any },
  rpc: vi.fn(),
  subUpdates: [] as any[],
  revalidate: vi.fn(),
  clear: vi.fn(async (..._a: any[]) => {}),
}))

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: mocks.revalidate }))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireAdminSectionEdit: vi.fn(async () => ({ ok: true, access: { userId: 'u1' } })),
}))
vi.mock('@/lib/rate-limit/wrap', () => ({
  withRateLimit: (_name: unknown, fn: (user: unknown, ...a: any[]) => unknown) => (...a: any[]) => fn({ id: 'u1' }, ...a),
}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    rpc: mocks.rpc,
    from: (table: string) => {
      const q: any = {
        select: () => q, eq: () => q, limit: () => q,
        update: (patch: unknown) => { if (table === 'doc201_renewal_submissions') mocks.subUpdates.push(patch); return q },
        maybeSingle: async () => ({
          data: table === 'doc201_renewal_submissions' ? mocks.sub.current : table === 'employee_document_records' ? mocks.rec.current : null,
          error: null,
        }),
      }
      return q
    },
  }),
}))
const audit = vi.hoisted(() => vi.fn(async (..._a: any[]) => {}))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: audit }))
vi.mock('@/lib/notifications/supervisor-notify', () => ({ notifySupervisors: vi.fn(async () => {}) }))
vi.mock('@/lib/doc201/renewal-notify', () => ({
  notifyGuardRenewalDecided: vi.fn(async () => {}), notifyGuardRenewalReopened: vi.fn(async () => {}),
}))
vi.mock('@/lib/doc201/renewal-server', () => ({ clearMarkerAndStub: mocks.clear, stampPendingMarker: vi.fn(async () => ({ ok: true })) }))

import { approveRenewal } from '../actions'
import { addDaysPHT, todayPHT } from '@/lib/datetime/pht'

const PROPOSED = addDaysPHT(todayPHT(), 400)
const CURRENT = addDaysPHT(todayPHT(), 700)

beforeEach(() => {
  vi.clearAllMocks()
  mocks.subUpdates.length = 0
  mocks.sub.current = {
    id: '5ab00000-0000-4000-8000-0000000000a1', status: 'pending', rev: 4, employee_id: 'emp-1', document_type_id: 'type-A', detachment_id: null,
    submitted_by: 'u2', submitted_at: '2026-11-01T00:00:00Z', proposed_expiry: PROPOSED,
    issue_date: null, document_number: null, file_path: 'renewals/emp-1/x.pdf', file_name: 'x.pdf', file_size: 1, mime_type: 'application/pdf',
    document_types: { key: 'nbi', label: 'NBI', reminder_days: [60, 30, 7] },
    employees: { full_name: 'Juan', user_id: null, linked_user_ids: [] },
  }
  mocks.rec.current = { id: 'rec-1', expiry_date: CURRENT, file_path: null, pending_renewal_id: '5ab00000-0000-4000-8000-0000000000a1' }
  mocks.rpc.mockResolvedValue({ data: { status: 'ok', outcome: 'already_current' }, error: null })
})

describe('approveRenewal already_current', () => {
  it('closes through the RPC with the decision evidence and revalidates once per path', async () => {
    const res = await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1', correctedExpiry: addDaysPHT(todayPHT(), 500) })
    expect(res).toEqual({ ok: true, outcome: 'already_current' })
    expect(mocks.rpc).toHaveBeenCalledTimes(1)
    expect(mocks.rpc).toHaveBeenCalledWith('doc201_close_submission_already_current', {
      p_submission_id: '5ab00000-0000-4000-8000-0000000000a1', p_actor: 'u1', p_effective_expiry: addDaysPHT(todayPHT(), 500), p_current_expiry: CURRENT,
      p_expected_rev: 4, // R3-B4: the close is bound to the revision loaded (a reject + reopen after the check must not be confirmed)
    })
    expect(mocks.subUpdates).toEqual([])            // no app-side claim any more
    expect(mocks.clear).not.toHaveBeenCalled()      // the RPC clears the marker / stub itself
    expect(mocks.revalidate).toHaveBeenCalledTimes(3)
  })

  it('maps already_decided to the existing ALREADY_DECIDED_ERROR and revalidates nothing', async () => {
    mocks.rpc.mockResolvedValue({ data: { status: 'already_decided' }, error: null })
    expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1' })).toEqual({ error: 'This submission was already decided.' })
    expect(mocks.revalidate).not.toHaveBeenCalled()
  })

  // R3-B4: the closer answers rev_changed when the row is still pending at another revision (rejected and reopened after the approver's check).
  // Failure caught: reading it as the generic retry (or as ok) would confirm, or never explain, a renewal the reviewer did not see.
  it('maps rev_changed to "changed since you opened it" and revalidates nothing', async () => {
    mocks.rpc.mockResolvedValue({ data: { status: 'rev_changed' }, error: null })
    expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1' })).toEqual({ error: 'This renewal changed since you opened it — refresh and try again.' })
    expect(mocks.revalidate).not.toHaveBeenCalled()
  })

  it.each([
    ['rpc error', { data: null, error: { code: 'XX000' } }],
    ['not_found', { data: { status: 'not_found' }, error: null }],
    ['invalid', { data: { status: 'invalid', reason: 'unknown_actor' }, error: null }],
    ['empty', { data: null, error: null }],
  ])('%s: a fixed retry sentence, nothing revalidated', async (_n, result) => {
    mocks.rpc.mockResolvedValue(result)
    expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1' })).toEqual({ error: 'Could not close the renewal. Please retry.' })
    expect(mocks.revalidate).not.toHaveBeenCalled()
  })

  it('a thrown RPC is the same fixed sentence', async () => {
    mocks.rpc.mockRejectedValue(new Error('network'))
    expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1' })).toEqual({ error: 'Could not close the renewal. Please retry.' })
  })
})
