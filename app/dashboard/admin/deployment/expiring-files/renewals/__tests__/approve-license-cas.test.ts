import { describe, it, expect, vi, beforeEach } from 'vitest'

// approveRenewal for a Security License: the licence (employees.license_expiry_date), INCLUDING NULL, is the authority
// for the plan; the raw read goes to doc201_apply_renewal as the compare-and-swap baseline (prev_license, LESC only);
// the named raise maps to the fixed "changed" text, reverts the claim and removes the orphaned scan copy.
const mocks = vi.hoisted(() => ({
  sub: { current: null as any },
  rec: { current: null as any },
  emp: { current: null as any, error: null as any },
  event: { current: null as any, error: null as any },
  eventLookups: 0,
  eventQueue: [] as any[],
  // what the submission row says about THIS attempt (applied_claim_id): 'none' | 'this' | 'other' | 'error'; the queue is consumed first
  applied: 'none' as string,
  appliedQueue: [] as string[],
  appliedReads: 0,
  revertMiss: false,
  claimError: null as any,
  revertError: null as any,
  revertThrow: false,
  updateEqs: [] as any[],
  subUpdates: [] as any[],
  apply: vi.fn(),
  copy: vi.fn(async (..._a: any[]) => ({ error: null })),
  remove: vi.fn(async (..._a: any[]) => ({ error: null })),
  revalidate: vi.fn(),
}))

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: mocks.revalidate }))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireAdminSectionEdit: vi.fn(async () => ({ ok: true, access: { userId: 'u1' } })),
}))
vi.mock('@/lib/rate-limit/wrap', () => ({
  withRateLimit: (_name: unknown, fn: (user: unknown, ...a: any[]) => unknown) => (...a: any[]) => fn({ id: 'u1' }, ...a),
}))
// The LESC approvals below carry the approver's address check (a licence is an address document): the on-file address the check compares against.
vi.mock('@/lib/employees/pii-lookup', () => ({
  loadEmployeePii: async () => new Map([['emp-1', { street: 'Old Sample St', barangay: 'Old Brgy', city: 'Sample City', province: null }]]),
}))
vi.mock('@/lib/supabase/admin', () => { const mod = {
  createAdminClient: () => ({
    storage: { from: () => ({ copy: mocks.copy, remove: mocks.remove }) },
    // the checked claim (an address document) answers ok; every other rpc is the test's own
    rpc: async (name: string, args: unknown) => name === 'doc201_renewal_claim_approve_checked'
      ? { data: { status: 'ok' }, error: null, status: 200 }
      : mocks.apply(name, args),
    from: (table: string) => {
      let selected = ''
      const q: any = {
        select: (cols: string) => { selected = cols; return q }, eq: () => q, limit: () => q,
        update: (patch: unknown) => {
          if (table === 'doc201_renewal_submissions') mocks.subUpdates.push(patch)
          const isRevert = (patch as any).status === 'pending'
          const u: any = {
            eq: (col: string, val: unknown) => { if (isRevert) mocks.updateEqs.push([col, val]); return u },
            // a guarded revert that matches nothing (the apply consumed the claim): zero rows
            select: () => ({
              maybeSingle: async () => {
                if ((patch as any).status === 'approved' && mocks.claimError) return { data: null, error: mocks.claimError }
                if (isRevert && mocks.revertThrow) throw new Error('boom')
                if (isRevert && mocks.revertError) return { data: null, error: mocks.revertError }
                return { data: mocks.revertMiss && isRevert ? null : { id: '5ab00000-0000-4000-8000-0000000000a1' }, error: null }
              },
            }),
            then: (r: any) => r({ error: null }),
          }
          return u
        },
        maybeSingle: async () => {
          if (table === 'employees') return { data: mocks.emp.current, error: mocks.emp.error }
          if (table === 'doc201_renewal_submissions' && selected === 'applied_claim_id') {
            mocks.appliedReads += 1
            const mode = mocks.appliedQueue.length ? mocks.appliedQueue.shift() : mocks.applied
            if (mode === 'error') return { data: null, error: { code: 'XX000' } }
            const claimId = (mocks.subUpdates[0] as any)?.claim_id
            return { data: { applied_claim_id: mode === 'this' ? claimId : mode === 'other' ? 'another-attempt' : null }, error: null }
          }
          if (table === 'employee_document_events') mocks.eventLookups += 1
          if (table === 'employee_document_events') return { data: mocks.eventQueue.length ? mocks.eventQueue.shift() : mocks.event.current, error: mocks.event.error }
          return {
            data: table === 'doc201_renewal_submissions' ? mocks.sub.current
              : table === 'employee_document_records' ? mocks.rec.current : null,
            error: null,
          }
        },
      }
      return q
    },
  }),
}; return { ...mod, createAdminClientAs: () => mod.createAdminClient() } })
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: vi.fn(async () => {}) }))
vi.mock('@/lib/notifications/supervisor-notify', () => ({ notifySupervisors: vi.fn(async () => {}) }))
vi.mock('@/lib/doc201/renewal-notify', () => ({
  notifyGuardRenewalDecided: vi.fn(async () => {}), notifyGuardRenewalReopened: vi.fn(async () => {}),
}))
vi.mock('@/lib/doc201/renewal-server', () => ({
  clearMarkerAndStub: vi.fn(async () => {}), stampPendingMarker: vi.fn(async () => ({ ok: true })),
}))

import { approveRenewal, rejectRenewal } from '../actions'
import { logAuditEvent } from '@/lib/audit-log'
import { notifySupervisors } from '@/lib/notifications/supervisor-notify'
import { addDaysPHT, todayPHT } from '@/lib/datetime/pht'

const RETRY_LICENCE = { error: 'Could not verify the licence expiry. Please retry.' }
const CHANGED = { error: 'The licence expiry changed while you were approving. Refresh and review this renewal again.' }
const GENERIC = { error: 'Could not apply the renewal. Please retry.' }
const RELOAD = { error: 'We could not confirm whether the renewal was applied. Reload the page and check the document before doing anything else.' }

const ON_FILE = { street: 'Old Sample St', barangay: 'Old Brgy', city: 'Sample City', province: null }
const CHECK = { addressCheck: { kind: 'matches' as const, expected: ON_FILE, scanChecked: true } }
const PROPOSED = addDaysPHT(todayPHT(), 400)
const RECORD_DATE_BELOW = addDaysPHT(todayPHT(), 100)
const RECORD_DATE_ABOVE = addDaysPHT(todayPHT(), 700)

function setSub(typeKey: string) {
  mocks.sub.current = {
    id: '5ab00000-0000-4000-8000-0000000000a1', status: 'pending', rev: 4, employee_id: 'emp-1', document_type_id: 'type-A', detachment_id: null,
    submitted_by: 'u2', submitted_at: '2026-11-01T00:00:00Z', proposed_expiry: PROPOSED,
    issue_date: null, document_number: null, file_path: 'renewals/emp-1/x.pdf', file_name: 'x.pdf', file_size: 1, mime_type: 'application/pdf',
    document_types: { key: typeKey, label: 'Doc', reminder_days: [60, 30, 7] },
    employees: { full_name: 'Juan', user_id: null, linked_user_ids: [] },
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.subUpdates.length = 0
  mocks.apply.mockReset()
  mocks.apply.mockResolvedValue({ data: null, error: null, status: 204 })
  mocks.emp.current = { license_expiry_date: null }
  mocks.emp.error = null
  mocks.event.current = null
  mocks.event.error = null
  mocks.eventLookups = 0
  mocks.eventQueue.length = 0
  mocks.revertMiss = false
  mocks.claimError = null
  mocks.revertError = null
  mocks.revertThrow = false
  mocks.updateEqs.length = 0
  mocks.applied = 'none'
  mocks.appliedQueue.length = 0
  mocks.appliedReads = 0
  setSub('medical_cert')
  mocks.rec.current = { id: 'rec-1', expiry_date: RECORD_DATE_BELOW, file_path: null, pending_renewal_id: '5ab00000-0000-4000-8000-0000000000a1' }
})

const payload = () => (mocks.apply.mock.calls[0][1] as any).p

describe('LESC approval reads the licence, not the record', () => {
  // a licence is an address document: every approval below carries the approver's check (an approve without one is refused before this logic runs)
  beforeEach(() => setSub('security_license'))
  it.each([
    ['below the proposal', RECORD_DATE_BELOW],
    ['above the proposal', RECORD_DATE_ABOVE],
  ])('NULL licence + record dated %s: writes as new_record with old_expiry NULL', async (_n, recDate) => {
    mocks.rec.current = { ...mocks.rec.current, expiry_date: recDate }
    mocks.emp.current = { license_expiry_date: null }
    expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1', ...CHECK })).toEqual({ ok: true, outcome: 'approved' })
    expect(payload()).toMatchObject({ event_kind: 'new_record', old_expiry: null, new_expiry: PROPOSED, is_lesc: true })
    expect(payload().prev_license).toEqual({ expiry_date: null })
  })

  it('dated licence below the proposal: renewed, old_expiry and the baseline are the raw licence', async () => {
    mocks.emp.current = { license_expiry_date: RECORD_DATE_BELOW }
    mocks.rec.current = { ...mocks.rec.current, expiry_date: RECORD_DATE_ABOVE }
    await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1', ...CHECK })
    expect(payload()).toMatchObject({ event_kind: 'renewed', old_expiry: RECORD_DATE_BELOW })
    expect(payload().prev_license).toEqual({ expiry_date: RECORD_DATE_BELOW })
  })

  it('dated licence at or above the proposal closes already_current through the close RPC only (no apply RPC, no app-side claim)', async () => {
    mocks.emp.current = { license_expiry_date: PROPOSED }
    mocks.apply.mockResolvedValue({ data: { status: 'ok', outcome: 'already_current' }, error: null })
    const res = await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1', ...CHECK })
    expect(res).toEqual({ ok: true, outcome: 'already_current' })
    expect(mocks.apply).toHaveBeenCalledTimes(1)
    // an address document closes through the checked wrapper (the close and its check row are one transaction)
    expect(mocks.apply.mock.calls[0][0]).toBe('doc201_close_already_current_checked')
    // R3-B4: the checked close is bound to the revision loaded, as the checked claim is (a reject + reopen after the check cannot be confirmed)
    expect((mocks.apply.mock.calls[0][1] as any).p_check.expected_rev).toBe(4)
    expect(mocks.subUpdates).toEqual([])
    expect(mocks.copy).not.toHaveBeenCalled()
  })

  it('missing employee row: retryable error, nothing claimed, copied or applied', async () => {
    mocks.emp.current = null
    expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1', ...CHECK })).toEqual(RETRY_LICENCE)
    expect(mocks.subUpdates).toEqual([])
    expect(mocks.copy).not.toHaveBeenCalled()
    expect(mocks.apply).not.toHaveBeenCalled()
  })

  it('failed employee read: same retryable error before any claim', async () => {
    mocks.emp.current = null
    mocks.emp.error = { code: 'XX000' }
    expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1', ...CHECK })).toEqual(RETRY_LICENCE)
    expect(mocks.subUpdates).toEqual([])
  })
})

describe('payload shape', () => {
  it('non-LESC types send no prev_license key at all', async () => {
    setSub('medical_cert')
    mocks.rec.current = { ...mocks.rec.current, expiry_date: null }
    await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1' })
    expect(payload().is_lesc).toBe(false)
    expect('prev_license' in payload()).toBe(false)
  })
})

describe('doc201_license_changed from the RPC', () => {
  beforeEach(() => {
    mocks.emp.current = { license_expiry_date: RECORD_DATE_BELOW }
  })

  it('maps to the fixed text, reverts the claim to pending and removes the orphaned scan copy', async () => {
    mocks.apply.mockResolvedValue({ data: null, error: { code: 'P0001', message: 'doc201_license_changed' }, status: 400 })
    expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1' })).toEqual(CHANGED)
    expect(mocks.subUpdates.map((u: any) => u.status)).toEqual(['approved', 'pending'])
    const destKey = (mocks.apply.mock.calls[0][1] as any).p.file_path
    expect(mocks.copy).toHaveBeenCalledWith('renewals/emp-1/x.pdf', destKey)
    expect(mocks.remove).toHaveBeenCalledWith([destKey])
  })

  it('a failing storage cleanup does not change the answer', async () => {
    mocks.apply.mockResolvedValue({ data: null, error: { code: 'P0001', message: 'doc201_license_changed' }, status: 400 })
    mocks.remove.mockRejectedValueOnce(new Error('boom'))
    expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1' })).toEqual(CHANGED)
  })

  it('a transport failure keeps the generic text, reverts the claim and leaves the scan alone', async () => {
    mocks.apply.mockResolvedValue({ data: null, error: { code: '', message: 'fetch failed' }, status: 0 })
    expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1' })).toEqual(GENERIC)
    expect(mocks.subUpdates.map((u: any) => u.status)).toEqual(['approved', 'pending'])
    expect(mocks.remove).not.toHaveBeenCalled()
  })

  it('the apply payload carries the claim it made (claim_expiry = the expiry being applied)', async () => {
    await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1' })
    expect(payload().claim_expiry).toBe(PROPOSED)
  })

  it('the apply payload binds the call to this attempt: claim_id is the id the claim wrote', async () => {
    await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1' })
    expect(mocks.subUpdates[0].claim_id).toMatch(/^[0-9a-f-]{36}$/)
    expect(payload().claim_id).toBe(mocks.subUpdates[0].claim_id)
    expect('claim_decided_at' in payload()).toBe(false)
  })

  it('the revert is guarded by this attempt\'s claim_id and clears it', async () => {
    mocks.apply.mockResolvedValue({ data: null, error: { code: 'P0001', message: 'doc201_license_changed' }, status: 400 })
    await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1' })
    expect(mocks.updateEqs).toContainEqual(['claim_id', mocks.subUpdates[0].claim_id])
    expect(mocks.subUpdates[1]).toMatchObject({ status: 'pending', claim_id: null, approved_expiry: null, decided_by: null, decided_at: null })
  })

  // The submission was reverted / rejected / re-claimed while this call ran: the RPC wrote nothing and the row is someone else's,
  // so reverting to pending would hit THEIR claim.
  it('doc201_claim_lost where the row is someone else\'s: already-decided text, no revert, the orphaned scan copy removed', async () => {
    mocks.apply.mockResolvedValue({ data: null, error: { code: 'P0001', message: 'doc201_claim_lost' }, status: 400 })
    mocks.applied = 'other'
    expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1' })).toEqual({ error: 'This submission was already decided.' })
    expect(mocks.subUpdates.map((u: any) => u.status)).toEqual(['approved'])
    expect(mocks.appliedReads).toBe(1)
    expect(mocks.remove).toHaveBeenCalledWith([(mocks.apply.mock.calls[0][1] as any).p.file_path])
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  // The same RPC payload delivered twice: the first call committed (record points at the scan), the second is refused with claim_lost.
  it('doc201_claim_lost where applied_claim_id is this attempt\'s: success tail, the scan the record points at is NOT deleted', async () => {
    mocks.apply.mockResolvedValue({ data: null, error: { code: 'P0001', message: 'doc201_claim_lost' }, status: 400 })
    mocks.applied = 'this'
    expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1' })).toEqual({ ok: true, outcome: 'approved' })
    expect(mocks.subUpdates.map((u: any) => u.status)).toEqual(['approved'])
    expect(mocks.remove).not.toHaveBeenCalled()
  })

  it('doc201_claim_lost with an unreadable row: keeps the scan and says to check the document', async () => {
    mocks.apply.mockResolvedValue({ data: null, error: { code: 'P0001', message: 'doc201_claim_lost' }, status: 400 })
    mocks.applied = 'error'
    expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1' })).toEqual(RELOAD)
    expect(mocks.remove).not.toHaveBeenCalled()
    expect(mocks.subUpdates.map((u: any) => u.status)).toEqual(['approved'])
  })

  // The claim UPDATE may have committed with only its response lost: left alone, the row stays approved with nothing applied.
  it('a claim transport error reverts with a revert guarded by that attempt\'s claim_id and says to retry', async () => {
    mocks.claimError = { code: '', message: 'fetch failed' }
    expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1' })).toEqual(
      { error: 'Could not start the approval. Please retry.' },
    )
    expect(mocks.subUpdates.map((u: any) => u.status)).toEqual(['approved', 'pending'])
    expect(mocks.updateEqs).toContainEqual(['claim_id', mocks.subUpdates[0].claim_id])
    expect(mocks.copy).not.toHaveBeenCalled()
  })

  it('a claim transport error whose revert also fails says to check the row', async () => {
    mocks.claimError = { code: '', message: 'fetch failed' }
    mocks.revertError = { code: 'XX000' }
    mocks.applied = 'error'
    expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1' })).toEqual(RELOAD)
  })

  it('a definite rollback (licence changed) reverts with no applied read', async () => {
    mocks.apply.mockResolvedValue({ data: null, error: { code: 'P0001', message: 'doc201_license_changed' }, status: 400 })
    mocks.applied = 'this' // would be found if anyone looked
    expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1' })).toEqual(CHANGED)
    expect(mocks.appliedReads).toBe(0)
    expect(mocks.subUpdates.map((u: any) => u.status)).toEqual(['approved', 'pending'])
  })

  it('a copy failure (the apply RPC never ran) reverts with no applied read', async () => {
    mocks.copy.mockResolvedValueOnce({ error: { message: 'boom' } } as any)
    mocks.applied = 'this'
    expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1' })).toEqual({ error: 'Could not copy the scan into the document store. Please retry.' })
    expect(mocks.apply).not.toHaveBeenCalled()
    expect(mocks.appliedReads).toBe(0)
    expect(mocks.subUpdates.map((u: any) => u.status)).toEqual(['approved', 'pending'])
  })

  // The apply RPC can commit (record written, claim consumed: applied_claim_id = this attempt's claim_id) and still lose its response.
  it('a lost response after a committed apply (applied_claim_id is this attempt\'s) finishes the success tail and does not revert', async () => {
    setSub('medical_cert')
    mocks.sub.current.detachment_id = 'det-1'
    mocks.apply.mockResolvedValue({ data: null, error: { code: '', message: 'fetch failed' }, status: 0 })
    mocks.applied = 'this'
    expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1' })).toEqual({ ok: true, outcome: 'approved' })
    expect(mocks.subUpdates.map((u: any) => u.status)).toEqual(['approved'])
    expect(notifySupervisors).toHaveBeenCalledTimes(1)
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      action: 'doc201_renewal.approve', metadata: expect.objectContaining({ recoveredAfterLostResponse: true }),
    }))
    expect(mocks.revalidate).toHaveBeenCalled()
    expect(mocks.remove).not.toHaveBeenCalled()
  })

  // The RPC consumes the claim when it commits, so the revert (guarded by claim_id) can miss AFTER the first read saw nothing.
  it('a lost response where the guarded revert misses and the row now shows this attempt applied finishes the success tail', async () => {
    mocks.apply.mockResolvedValue({ data: null, error: { code: '', message: 'fetch failed' }, status: 0 })
    mocks.revertMiss = true
    mocks.appliedQueue.push('none', 'this') // not applied before the revert, applied after it missed
    expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1' })).toEqual({ ok: true, outcome: 'approved' })
    expect(mocks.appliedReads).toBe(2)
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      action: 'doc201_renewal.approve', metadata: expect.objectContaining({ recoveredAfterLostResponse: true }),
    }))
  })

  it('a lost response where the guarded revert misses and the row was never applied by this attempt: the row moved on, generic retry text', async () => {
    mocks.apply.mockResolvedValue({ data: null, error: { code: '', message: 'fetch failed' }, status: 0 })
    mocks.revertMiss = true
    expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1' })).toEqual(GENERIC)
    expect(mocks.appliedReads).toBe(2)
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  it('a lost response with nothing applied reverts to pending', async () => {
    mocks.apply.mockResolvedValue({ data: null, error: { code: '', message: 'fetch failed' }, status: 0 })
    expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1' })).toEqual(GENERIC)
    expect(mocks.appliedReads).toBe(1)
    expect(mocks.subUpdates.map((u: any) => u.status)).toEqual(['approved', 'pending'])
  })

  // R1-B1: a failed read of the row must not strand an unapplied claim as approved (neither approve nor reject accept a non-pending row).
  it('a lost response whose applied read fails still runs the guarded revert (the claim is not left approved)', async () => {
    mocks.apply.mockResolvedValue({ data: null, error: { code: '', message: 'fetch failed' }, status: 0 })
    mocks.appliedQueue.push('error')
    expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1' })).toEqual(GENERIC)
    expect(mocks.subUpdates.map((u: any) => u.status)).toEqual(['approved', 'pending'])
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  it('a failed applied read whose revert also misses cannot rule out a commit: reload-and-check text', async () => {
    mocks.apply.mockResolvedValue({ data: null, error: { code: '', message: 'fetch failed' }, status: 0 })
    mocks.revertMiss = true
    mocks.applied = 'error'
    expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1' })).toEqual(RELOAD)
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  // R1-B2: a revert that errored or threw proved nothing; the apply may still commit, so the reviewer must not be told to retry.
  it.each([
    ['returns an error', { revertError: { code: '57014' } }],
    ['throws', { revertThrow: true }],
  ])('a lost response whose revert %s and nothing is applied says reload and check, not retry', async (_n, patch) => {
    mocks.apply.mockResolvedValue({ data: null, error: { code: '', message: 'fetch failed' }, status: 0 })
    Object.assign(mocks, patch)
    expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1' })).toEqual(RELOAD)
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  it('a revert that errors but the row shows this attempt applied finishes the success tail', async () => {
    mocks.apply.mockResolvedValue({ data: null, error: { code: '', message: 'fetch failed' }, status: 0 })
    mocks.revertError = { code: '57014' }
    mocks.appliedQueue.push('none', 'this')
    expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1' })).toEqual({ ok: true, outcome: 'approved' })
  })

  // R1-B3 / R1-B4: another attempt's apply on the same submission and expiry must never be reported as this attempt's success.
  it('the row shows ANOTHER attempt\'s applied_claim_id: not this attempt\'s success (no audit, no notifications)', async () => {
    setSub('medical_cert')
    mocks.sub.current.detachment_id = 'det-1'
    mocks.apply.mockResolvedValue({ data: null, error: { code: '', message: 'fetch failed' }, status: 0 })
    mocks.applied = 'other'
    mocks.revertMiss = true
    expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1' })).toEqual(GENERIC)
    expect(logAuditEvent).not.toHaveBeenCalled()
    expect(notifySupervisors).not.toHaveBeenCalled()
  })

  it('a definite refusal whose revert errors says reload and check (the claim may be stuck approved)', async () => {
    mocks.apply.mockResolvedValue({ data: null, error: { code: 'P0001', message: 'doc201_license_changed' }, status: 400 })
    mocks.revertError = { code: '57014' }
    expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1' })).toEqual(RELOAD)
  })

  it('another database error keeps the generic text and leaves the scan alone', async () => {
    mocks.apply.mockResolvedValue({ data: null, error: { code: 'P0001', message: 'something_else' }, status: 400 })
    expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1' })).toEqual(GENERIC)
    expect(mocks.remove).not.toHaveBeenCalled()
  })
})

describe('rejectRenewal on a pending row whose apply already committed', () => {
  it('is refused when the row carries an applied_claim_id (no event needed)', async () => {
    mocks.sub.current = { ...mocks.sub.current, applied_claim_id: 'attempt-1' }
    expect(await rejectRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1', reason: 'typo' })).toEqual({ error: 'This renewal was already applied — approve it to finish, or ask HR.' })
    expect(mocks.subUpdates).toEqual([])
  })

  it('is refused and writes nothing (the employee would keep the applied data)', async () => {
    mocks.event.current = { id: 'evt-1' }
    const res = await rejectRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1', reason: 'typo' })
    expect(res).toEqual({ error: 'This renewal was already applied — approve it to finish, or ask HR.' })
    expect(mocks.subUpdates).toEqual([])
  })

  it('fails closed when the event lookup errors', async () => {
    mocks.event.error = { code: 'XX000' }
    expect(await rejectRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1', reason: 'typo' })).toEqual({ error: 'Could not verify the renewal. Please retry.' })
    expect(mocks.subUpdates).toEqual([])
  })

  it('still rejects a pending row with no event', async () => {
    expect(await rejectRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1', reason: 'typo' })).toEqual({ ok: true, outcome: 'rejected' })
    expect(mocks.subUpdates.map((u: any) => u.status)).toEqual(['rejected'])
  })
})
