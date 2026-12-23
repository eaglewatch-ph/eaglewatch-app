import { describe, it, expect, vi, beforeEach } from 'vitest'

// approveRenewal (and bulkApproveRenewals, which calls it) must refuse BEFORE any claim unless the
// (employee, type) record still carries this submission's pending marker. A hand type change (or a
// failed stamp whose cleanup also failed) can leave an orphan pending submission whose approval would
// recreate a record at the old type.
const mocks = vi.hoisted(() => ({
  sub: { current: null as any },
  rec: { current: null as any },
  event: { current: null as any },
  recErr: { current: null as any },
  eventErr: { current: null as any },
  empErr: { current: null as any },
  tablesRead: [] as string[],
  claim: { current: null as any },
  // the answer of a stale-claim take-over (an update back to 'pending'); a hit also puts the stored row back to pending
  takeover: { current: null as any },
  // a missed take-over because the apply committed first: the reload then shows the claim consumed (claim_id null), not the stale one
  consumedOnMiss: { current: false },
  // a take-over update that answers with a transport error (no data)
  takeoverErr: { current: null as any },
  // when not undefined, what the reload shows after a take-over update (null = row not readable)
  reloadAfterHit: { current: undefined as any },
  // the claim misses because the row's rev moved on, while the row is still pending (a promise edit, a detachment merge, a reopen)
  revMiss: { current: false },
  filters: [] as any[],
  subUpdates: [] as any[],
  apply: vi.fn(),
  copy: vi.fn(async () => ({ error: null })),
  revalidate: vi.fn(),
}))

vi.mock('server-only', () => ({}))
// The address check reads doc201_renewal_address through selectAllInChunks (no address rows here: nothing proposes a different address).
vi.mock('@/lib/supabase/chunked-in', () => ({ selectAllInChunks: async () => [] }))
// The LESC case below carries the approver's address check; this is the address on file it compares against.
vi.mock('@/lib/employees/pii-lookup', () => ({
  loadEmployeePii: async () => new Map([['emp-1', { street: 'Old Sample St', barangay: 'Old Brgy', city: 'Sample City', province: null }]]),
}))
vi.mock('next/cache', () => ({ revalidatePath: mocks.revalidate }))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireAdminSectionEdit: vi.fn(async () => ({ ok: true, access: { userId: 'u1' } })),
}))
vi.mock('@/lib/rate-limit/wrap', () => ({
  withRateLimit: (_name: unknown, fn: (user: unknown, ...a: any[]) => unknown) => (...a: any[]) => fn({ id: 'u1' }, ...a),
}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClientAs: () => ({ rpc: mocks.apply }),
  createAdminClient: () => ({
    storage: { from: () => ({ copy: mocks.copy }) },
    rpc: mocks.apply,
    from: (table: string) => {
      const q: any = {
        select: () => q, eq: () => q, limit: () => q,
        update: (patch: unknown) => { if (table === 'doc201_renewal_submissions') mocks.subUpdates.push(patch); return q },
        maybeSingle: async () => {
          mocks.tablesRead.push(table)
          // a failed read comes back as {data:null, error}, never as an empty result
          if (table === 'employee_document_records' && mocks.recErr.current) return { data: null, error: mocks.recErr.current }
          if (table === 'employee_document_events' && mocks.eventErr.current) return { data: null, error: mocks.eventErr.current }
          if (table === 'employees' && mocks.empErr.current) return { data: null, error: mocks.empErr.current }
          return {
            data: table === 'doc201_renewal_submissions' ? mocks.sub.current
              : table === 'employee_document_records' ? mocks.rec.current
              : table === 'employee_document_events' ? mocks.event.current : null,
            error: null,
          }
        },
      }
      // the claim is `update().eq()....select().maybeSingle()` on the submissions table: by default report a
      // lost claim so the proceeding case ends right after proving the claim was attempted
      // (`mocks.claim.current` makes it succeed).
      return table === 'doc201_renewal_submissions'
        ? {
          ...q,
          update: (patch: any) => {
            mocks.subUpdates.push(patch)
            const u: any = {}
            for (const n of ['eq', 'lt']) u[n] = (...a: unknown[]) => { mocks.filters.push([n, ...a]); return u }
            u.select = () => u
            u.maybeSingle = async () => {
              if (patch.status !== 'pending') {
                // a lost claim = someone decided the row meanwhile (a rev miss on a still-pending row: revMiss)
                if (!mocks.claim.current && !mocks.revMiss.current) mocks.sub.current = { ...mocks.sub.current, status: 'approved' }
                return { data: mocks.claim.current, error: null }
              }
              if (mocks.takeoverErr.current) {
                if (mocks.reloadAfterHit.current !== undefined) mocks.sub.current = mocks.reloadAfterHit.current
                return { data: null, error: mocks.takeoverErr.current }
              }
              if (mocks.takeover.current) mocks.sub.current = mocks.reloadAfterHit.current !== undefined ? mocks.reloadAfterHit.current : { ...mocks.sub.current, status: 'pending', claim_id: null, rev: Number(mocks.sub.current.rev) + 1 } // the rev trigger: one bump per UPDATE
              else if (mocks.consumedOnMiss.current) mocks.sub.current = { ...mocks.sub.current, claim_id: null }
              return { data: mocks.takeover.current, error: null }
            }
            return u
          },
        }
        : q
    },
  }),
}))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: vi.fn(async () => {}) }))
vi.mock('@/lib/notifications/supervisor-notify', () => ({ notifySupervisors: vi.fn(async () => {}) }))
vi.mock('@/lib/doc201/renewal-notify', () => ({
  notifyGuardRenewalDecided: vi.fn(async () => {}), notifyGuardRenewalReopened: vi.fn(async () => {}),
}))

import { approveRenewal, bulkApproveRenewals, rejectRenewal } from '../actions'
import { addDaysPHT, todayPHT } from '@/lib/datetime/pht'
import { logAuditEvent } from '@/lib/audit-log'

const REFUSED = { error: 'This submission no longer holds the document — reject it.' }
const DECIDED = { error: 'This submission was already decided.' }

beforeEach(() => {
  vi.clearAllMocks()
  mocks.subUpdates.length = 0
  mocks.event.current = null
  mocks.recErr.current = null
  mocks.eventErr.current = null
  mocks.empErr.current = null
  mocks.tablesRead.length = 0
  mocks.claim.current = null
  mocks.takeover.current = null
  mocks.consumedOnMiss.current = false
  mocks.takeoverErr.current = null
  mocks.reloadAfterHit.current = undefined
  mocks.filters.length = 0
  mocks.revMiss.current = false
  mocks.apply.mockReset()
  mocks.sub.current = {
    id: '5ab00000-0000-4000-8000-0000000000a1', status: 'pending', rev: 4, employee_id: 'emp-1', document_type_id: 'type-A', detachment_id: null,
    submitted_by: 'u2', submitted_at: '2026-11-01T00:00:00Z', proposed_expiry: addDaysPHT(todayPHT(), 200),
    issue_date: null, document_number: null, file_path: 'renewals/emp-1/x.pdf', file_name: 'x.pdf', file_size: 1, mime_type: 'application/pdf',
    document_types: { key: 'medical_cert', label: 'Medical', reminder_days: [60, 30, 7] },
    employees: { full_name: 'Juan', user_id: null, linked_user_ids: [] },
  }
  mocks.rec.current = { id: 'rec-1', expiry_date: null, file_path: null, pending_renewal_id: '5ab00000-0000-4000-8000-0000000000a1' }
})

describe('approve marker guard', () => {
  it('marker points at another submission: refused, no claim written', async () => {
    mocks.rec.current = { ...mocks.rec.current, pending_renewal_id: '5ab00000-0000-4000-8000-0000000000a3' }
    expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1' })).toEqual(REFUSED)
    expect(mocks.subUpdates).toEqual([])
    expect(mocks.apply).not.toHaveBeenCalled()
  })

  it('marker is null: refused, no claim written', async () => {
    mocks.rec.current = { ...mocks.rec.current, pending_renewal_id: null }
    expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1' })).toEqual(REFUSED)
    expect(mocks.subUpdates).toEqual([])
  })

  it('no record at the (employee, type): refused, no claim written', async () => {
    mocks.rec.current = null
    expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1' })).toEqual(REFUSED)
    expect(mocks.subUpdates).toEqual([])
  })

  it('matching marker: proceeds to the claim (existing behaviour)', async () => {
    // the mocked claim reports 0 rows, so the call ends with the already-decided error AFTER attempting the claim
    expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1' })).toEqual(DECIDED)
    expect(mocks.subUpdates).toHaveLength(1)
    expect(mocks.subUpdates[0]).toMatchObject({ status: 'approved' })
  })

  // R3 residual: an approver paused after verifying the marker, the row was rejected + cleared + reopened (rev moved on), and the
  // paused claim (id + status only) then landed on the reopened row, whose marker was not yet re-stamped. The claim is bound to the revision
  // the approver loaded, so it misses instead.
  describe('the claim is bound to the loaded revision', () => {
    const CHANGED = { error: 'This renewal changed since you opened it — refresh and try again.' }

    it('the plain claim carries the rev the submission was loaded at', async () => {
      mocks.claim.current = { id: '5ab00000-0000-4000-8000-0000000000a1' }
      mocks.apply.mockResolvedValue({ error: null, status: 200 })
      expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1' })).toEqual({ ok: true, outcome: 'approved' })
      expect(mocks.filters).toEqual(expect.arrayContaining([['eq', 'id', '5ab00000-0000-4000-8000-0000000000a1'], ['eq', 'status', 'pending'], ['eq', 'rev', 4]]))
    })

    it('a claim that misses on a STILL-PENDING row (the rev moved) says it changed: not "already decided", nothing copied or applied', async () => {
      mocks.revMiss.current = true
      expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1' })).toEqual(CHANGED)
      expect(mocks.copy).not.toHaveBeenCalled()
      expect(mocks.apply).not.toHaveBeenCalled()
    })

    it('a claim that misses because the row was decided keeps the already-decided answer', async () => {
      expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1' })).toEqual(DECIDED)
    })

    // R1-B2: the reviewer opened the panel at rev 3; the row was rejected and reopened elsewhere (now rev 4, pending again) before they clicked Approve.
    // Failure caught: the action loaded rev 4 itself and approved it, so the reviewer signed off on a row they never saw in this state.
    it('an approval whose DISPLAYED rev is stale is refused before any claim, copy or apply', async () => {
      expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1', expectedRev: 3 })).toEqual(CHANGED)
      expect(mocks.subUpdates).toEqual([])
      expect(mocks.copy).not.toHaveBeenCalled()
      expect(mocks.apply).not.toHaveBeenCalled()
    })

    it('the bulk approval refuses a row whose displayed rev is stale, per row, and a non-integer rev fails closed', async () => {
      const id = '5ab00000-0000-4000-8000-0000000000a1'
      const res = await bulkApproveRenewals({ submissionIds: [id], expectedRevs: [{ id, rev: 3 }] })
      expect(res).toMatchObject({ ok: true, approved: 0, failed: [{ submissionId: id, error: CHANGED.error }] })
      expect(await approveRenewal({ submissionId: id, expectedRev: '4' as unknown as number })).toEqual(CHANGED)
      expect(mocks.subUpdates).toEqual([])
    })

    it('the displayed rev that still matches goes on to the claim', async () => {
      expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1', expectedRev: 4 })).toEqual(DECIDED)
      expect(mocks.subUpdates).toHaveLength(1)
    })
  })

  // doc201_apply_renewal can COMMIT (record written, marker cleared, 'renewed' event inserted with this
  // submission_id) and still lose its response; the failure handler then puts the submission back to pending,
  // and the retry finds the marker gone.
  describe('retry after a committed apply whose response was lost', () => {
    const NEW_EXPIRY = addDaysPHT(todayPHT(), 365)
    beforeEach(() => {
      mocks.rec.current = { id: 'rec-1', expiry_date: NEW_EXPIRY, file_path: 'emp-1/type-A/y.pdf', pending_renewal_id: null }
      mocks.event.current = { id: 'ev-1', kind: 'renewed', new_expiry: NEW_EXPIRY }
    })

    it('closes the submission as approved without copying the scan or calling the RPC again', async () => {
      mocks.claim.current = { id: '5ab00000-0000-4000-8000-0000000000a1' }
      expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1' })).toEqual({ ok: true, outcome: 'approved' })
      expect(mocks.subUpdates).toHaveLength(1)
      expect(mocks.subUpdates[0]).toMatchObject({ status: 'approved', approved_expiry: NEW_EXPIRY, decided_by: 'u1' })
      expect(mocks.copy).not.toHaveBeenCalled()
      expect(mocks.apply).not.toHaveBeenCalled()
      expect(mocks.revalidate).toHaveBeenCalled()
    })

    it('the claim misses (decided meanwhile): already-decided error', async () => {
      mocks.claim.current = null
      expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1' })).toEqual(DECIDED)
      expect(mocks.subUpdates).toHaveLength(1)
      expect(mocks.copy).not.toHaveBeenCalled()
      expect(mocks.apply).not.toHaveBeenCalled()
    })

    it('marker is gone and NO event exists for this submission: still refused, no claim', async () => {
      mocks.event.current = null
      expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1' })).toEqual(REFUSED)
      expect(mocks.subUpdates).toEqual([])
      expect(mocks.apply).not.toHaveBeenCalled()
    })

    it('no record at all but an event for this submission: still closes it as approved', async () => {
      mocks.rec.current = null
      mocks.claim.current = { id: '5ab00000-0000-4000-8000-0000000000a1' }
      expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1' })).toEqual({ ok: true, outcome: 'approved' })
      expect(mocks.subUpdates[0]).toMatchObject({ status: 'approved' })
    })
  })

  // #2745 / #2748: a claim whose attempt died (revert timed out, claim committed after "please retry") leaves the row approved with claim_id set and
  // nothing applied. Approve and reject refused it forever; now a claim older than STALE_CLAIM_MINUTES is taken over back to pending first.
  describe('stale claim take-over', () => {
    const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString()
    const claimedRow = (decidedAt: string) => ({
      ...mocks.sub.current, status: 'approved', claim_id: 'claim-old', approved_expiry: addDaysPHT(todayPHT(), 200), decided_by: 'u9', decided_at: decidedAt,
    })

    it('approve on a stale claimed row takes it over, then claims and applies it', async () => {
      mocks.sub.current = claimedRow(minutesAgo(10))
      mocks.takeover.current = { id: '5ab00000-0000-4000-8000-0000000000a1' }
      mocks.claim.current = { id: '5ab00000-0000-4000-8000-0000000000a1' }
      mocks.apply.mockResolvedValue({ error: null, status: 200 })
      expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1' })).toEqual({ ok: true, outcome: 'approved' })
      expect(mocks.subUpdates[0]).toMatchObject({ status: 'pending', claim_id: null, approved_expiry: null, decided_by: null, decided_at: null })
      expect(mocks.subUpdates[1]).toMatchObject({ status: 'approved' })
      // the swap is bound to the stale claim and its age, so it can never undo a newer attempt's claim
      expect(mocks.filters).toEqual(expect.arrayContaining([['eq', 'status', 'approved'], ['eq', 'claim_id', 'claim-old'], ['lt', 'decided_at', expect.any(String)]]))
      expect(mocks.apply).toHaveBeenCalledTimes(1)
    })

    // R3-B3: the stuck row (rev 4) was taken over (rev 5) and, before the reload, rejected and reopened elsewhere (now pending at rev 6).
    // Failure caught: the reload accepted ANY pending row, so the approver claimed a revision nobody reviewed.
    it('the reload after the take-over shows a pending row at a revision the swap did not produce: changed since opened, no claim, no apply', async () => {
      mocks.sub.current = claimedRow(minutesAgo(10))
      mocks.takeover.current = { id: '5ab00000-0000-4000-8000-0000000000a1' }
      mocks.reloadAfterHit.current = { ...claimedRow(minutesAgo(10)), status: 'pending', claim_id: null, rev: 6 }
      mocks.claim.current = { id: '5ab00000-0000-4000-8000-0000000000a1' }
      expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1' })).toEqual({ error: 'This renewal changed since you opened it — refresh and try again.' })
      expect(mocks.subUpdates).toHaveLength(1) // the take-over swap only
      expect(mocks.apply).not.toHaveBeenCalled()
    })

    it('approve on a FRESH claimed row is refused: an apply may still be running, nothing is taken over', async () => {
      mocks.sub.current = claimedRow(minutesAgo(1))
      mocks.takeover.current = { id: '5ab00000-0000-4000-8000-0000000000a1' }
      expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1' })).toEqual(DECIDED)
      expect(mocks.subUpdates).toEqual([])
      expect(mocks.apply).not.toHaveBeenCalled()
    })

    it('the take-over misses (the apply committed first and consumed the claim): already decided, no second apply', async () => {
      mocks.sub.current = claimedRow(minutesAgo(10))
      mocks.takeover.current = null
      mocks.consumedOnMiss.current = true
      expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1' })).toEqual(DECIDED)
      expect(mocks.subUpdates).toHaveLength(1)
      expect(mocks.apply).not.toHaveBeenCalled()
    })

    // Catches: a take-over update that never committed (timeout) telling the reviewer "already decided" while the row still shows Stuck.
    it('the take-over did not commit (the same stale claim still owns the row): a retryable error, not already-decided', async () => {
      mocks.sub.current = claimedRow(minutesAgo(10))
      mocks.takeover.current = null
      const retry = { error: 'Could not reopen this stuck renewal. Please retry.' }
      expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1' })).toEqual(retry)
      expect(await rejectRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1', reason: 'Blurry scan' })).toEqual(retry)
      expect(mocks.apply).not.toHaveBeenCalled()
    })

    // Catches: a take-over leaves no trace of who took it from whom (it clears the previous reviewer's decision).
    it('a take-over that committed writes an audit event naming the previous decider and the actor; one that missed writes none', async () => {
      const decidedAt = minutesAgo(10)
      mocks.sub.current = claimedRow(decidedAt)
      mocks.takeover.current = { id: '5ab00000-0000-4000-8000-0000000000a1' }
      await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1' }) // ends at the lost claim; the take-over already happened
      expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
        action: 'doc201_renewal.take_over_stale_claim', resourceType: 'doc201_renewal_submissions', resourceId: '5ab00000-0000-4000-8000-0000000000a1',
        metadata: { claimId: 'claim-old', takenOverBy: 'u1', previousDecidedBy: 'u9', previousDecidedAt: decidedAt },
      }))

      vi.mocked(logAuditEvent).mockClear()
      mocks.sub.current = claimedRow(minutesAgo(10))
      mocks.takeover.current = null
      mocks.consumedOnMiss.current = true // the apply committed first: the swap missed
      await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1' })
      expect(logAuditEvent).not.toHaveBeenCalled()
    })

    // Catches (R1-B2): the caller's own take-over update FAILED (transport error, no data) while the reload shows the row pending
    // (someone else took it over), yet this caller is credited as `takenOverBy` in the audit trail.
    it('R1-B2: our take-over update errored and the row reloads pending: the caller is not credited with the take-over', async () => {
      mocks.sub.current = claimedRow(minutesAgo(10))
      mocks.takeover.current = null
      mocks.takeoverErr.current = { message: 'connection reset' }
      // another reviewer's take-over committed meanwhile: the reload shows the row pending
      mocks.reloadAfterHit.current = { ...mocks.sub.current, status: 'pending', claim_id: null, decided_by: null, decided_at: null }
      await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1' })
      const credited = vi.mocked(logAuditEvent).mock.calls.filter(([e]) => (e as any).metadata?.takenOverBy === 'u1')
      expect(credited).toEqual([])
    })

    // Catches (R1-B3): a take-over that COMMITTED but whose reload afterwards is unreadable skipping the audit event, so a
    // cleared previous decision goes unrecorded.
    it('R1-B3: the take-over committed but the reload returns nothing: the audit event naming the previous decider is still written once', async () => {
      const decidedAt = minutesAgo(10)
      mocks.sub.current = claimedRow(decidedAt)
      mocks.takeover.current = { id: '5ab00000-0000-4000-8000-0000000000a1' }
      mocks.reloadAfterHit.current = null
      await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1' })
      expect(logAuditEvent).toHaveBeenCalledTimes(1)
      expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
        action: 'doc201_renewal.take_over_stale_claim', resourceId: '5ab00000-0000-4000-8000-0000000000a1',
        metadata: { claimId: 'claim-old', takenOverBy: 'u1', previousDecidedBy: 'u9', previousDecidedAt: decidedAt },
      }))
    })

    it('reject on a stale claimed row takes it over, then rejects it', async () => {
      mocks.sub.current = claimedRow(minutesAgo(10))
      mocks.takeover.current = { id: '5ab00000-0000-4000-8000-0000000000a1' }
      mocks.claim.current = { id: '5ab00000-0000-4000-8000-0000000000a1' }
      mocks.apply.mockResolvedValue({ error: null }) // the marker cleanup rpc
      expect(await rejectRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1', reason: 'Blurry scan' })).toEqual({ ok: true, outcome: 'rejected' })
      expect(mocks.subUpdates[0]).toMatchObject({ status: 'pending', claim_id: null })
      expect(mocks.subUpdates[1]).toMatchObject({ status: 'rejected', rejected_reason: 'Blurry scan' })
    })
  })

  // h19: a failed read is not an empty read. A transient error must come back as a retryable error, never as
  // "this submission no longer holds the document — reject it".
  describe('read failures are retryable, not refusals', () => {
    it('the records read fails: retry error, no claim, no RPC, no events lookup', async () => {
      mocks.recErr.current = { message: 'connection reset' }
      expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1' })).toEqual({ error: 'Could not verify the document. Please retry.' })
      expect(mocks.subUpdates).toEqual([])
      expect(mocks.apply).not.toHaveBeenCalled()
      expect(mocks.copy).not.toHaveBeenCalled()
      expect(mocks.tablesRead).not.toContain('employee_document_events')
    })

    it('marker gone and the events lookup fails: retry error, no claim, no RPC', async () => {
      mocks.rec.current = { ...mocks.rec.current, pending_renewal_id: null }
      mocks.event.current = { id: 'ev-1', kind: 'renewed', new_expiry: addDaysPHT(todayPHT(), 365) }
      mocks.eventErr.current = { message: 'connection reset' }
      expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1' })).toEqual({ error: 'Could not verify the renewal. Please retry.' })
      expect(mocks.subUpdates).toEqual([])
      expect(mocks.apply).not.toHaveBeenCalled()
      expect(mocks.copy).not.toHaveBeenCalled()
    })

    it('LESC: the employees expiry read fails: retry error, no claim, no RPC, no copy', async () => {
      mocks.sub.current = { ...mocks.sub.current, document_types: { key: 'security_license', label: 'LESC', reminder_days: [60, 30, 7] } }
      mocks.empErr.current = { message: 'connection reset' }
      const addressCheck = { kind: 'matches' as const, expected: { street: 'Old Sample St', barangay: 'Old Brgy', city: 'Sample City', province: null }, scanChecked: true }
      expect(await approveRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1', addressCheck })).toEqual({ error: 'Could not verify the licence expiry. Please retry.' })
      expect(mocks.tablesRead).toContain('employees')
      expect(mocks.subUpdates).toEqual([])
      expect(mocks.apply).not.toHaveBeenCalled()
      expect(mocks.copy).not.toHaveBeenCalled()
    })
  })

  it('bulk approve goes through the same guard and reports the refusal per submission', async () => {
    mocks.rec.current = { ...mocks.rec.current, pending_renewal_id: '5ab00000-0000-4000-8000-0000000000a3' }
    expect(await bulkApproveRenewals({ submissionIds: ['5ab00000-0000-4000-8000-0000000000a1'] })).toEqual({
      ok: true, approved: 0, alreadyCurrent: 0, needSingleApproval: 0, failed: [{ submissionId: '5ab00000-0000-4000-8000-0000000000a1', error: REFUSED.error }],
    })
    expect(mocks.subUpdates).toEqual([])
  })
})
