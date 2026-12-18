import { describe, it, expect, vi, beforeEach } from 'vitest'

// reopenRenewal claims rejected -> pending, then stamps the marker. When the stamp fails its first write may still have
// committed with the response lost, so after reverting the submission to rejected the marker must be released too:
// a rejected submission left holding the record's marker blocks the guard's next renewal for that document.
//
// R4b: both undos act only on the revision they made. The forward claim is fenced on the rejected revision it read and hands back
// its own rev; the revert matches status pending AND that rev, so a later reject / reopen / edit is never undone. A revert that
// matches nothing may leave a pending row without its marker, so the stamp recovery runs and the answer is the neutral
// "changed" sentence with no success side effects.
const m = vi.hoisted(() => ({
  calls: [] as string[],
  stamp: vi.fn(),
  clear: vi.fn(),
  recover: vi.fn(),
  notify: vi.fn(async () => {}),
  audit: vi.fn(async () => {}),
  guardNotify: vi.fn(async () => {}),
  // eq filters of the two updates, in call order
  claimEqs: [] as unknown[][],
  revertEqs: [] as unknown[][],
  revertPatch: { current: null as unknown },
  // what the forward claim answers (a row with its own rev; null = missed)
  claimAnswer: { current: { rev: 7 } as { rev: number } | null },
  // what the revert answers
  revertAnswer: { current: { data: [{ id: '5ab00000-0000-4000-8000-0000000000a1' }], error: null } as { data: unknown; error: unknown } | 'throw' },
}))

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSectionEdit: vi.fn(async () => ({ ok: true, access: { userId: 'u1' } })) }))
vi.mock('@/lib/rate-limit/wrap', () => ({
  withRateLimit: (_n: unknown, fn: (user: unknown, ...a: any[]) => unknown) => (...a: any[]) => fn({ id: 'u1' }, ...a),
  gate: vi.fn(async () => ({ allowed: true })),
}))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: m.audit }))
vi.mock('@/lib/notifications/supervisor-notify', () => ({ notifySupervisors: m.notify }))
vi.mock('@/lib/doc201/renewal-notify', () => ({ notifyGuardRenewalDecided: vi.fn(async () => {}), notifyGuardRenewalReopened: m.guardNotify }))
vi.mock('@/lib/doc201/renewal-server', () => ({ clearMarkerAndStub: m.clear, stampPendingMarker: m.stamp, recoverPendingMarker: m.recover }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: (table: string) => {
      let op = 'select'
      const eqs: unknown[][] = []
      const q: any = {
        select: () => q, gt: () => q, limit: () => q,
        eq: (...a: unknown[]) => { eqs.push(a); return q },
        update: (patch: unknown) => { op = 'update'; m.revertPatch.current = patch; return q },
        maybeSingle: async () => {
          if (table === 'doc201_renewal_submissions' && op === 'update') {
            m.calls.push('claim'); m.claimEqs.push(...eqs)
            return { data: m.claimAnswer.current, error: null }
          }
          if (table === 'doc201_renewal_submissions') {
            return { data: { id: '5ab00000-0000-4000-8000-0000000000a1', status: 'rejected', rev: 5, employee_id: 'emp-1', document_type_id: 'type-A', detachment_id: 'det-1', submitted_by: 'u2',
              submitted_at: '2026-11-01T00:00:00Z', rejected_reason: 'typo', decided_by: 'u1', decided_at: '2026-11-02T00:00:00Z',
              document_types: { key: 'nbi', label: 'NBI' }, employees: { full_name: 'Juan' } }, error: null }
          }
          return { data: null, error: null }
        },
        then: (res: (v: unknown) => void, rej: (e: unknown) => void) => {
          if (table === 'doc201_renewal_submissions' && op === 'update') {
            m.calls.push('revert'); m.revertEqs.push(...eqs)
            if (m.revertAnswer.current === 'throw') return rej(new Error('socket hang up'))
            return res(m.revertAnswer.current)
          }
          return res({ data: table === 'doc201_renewal_submissions' && op === 'select' ? [] : null, error: null })
        },
      }
      return q
    },
  }),
}))

import { reopenRenewal } from '../actions'

const STAMP_FAILED = { error: 'Could not save the submission. Please try again.' }
const CHANGED_WHILE_SAVING = 'This renewal changed while it was being saved — refresh to see where it stands.'

beforeEach(() => {
  vi.clearAllMocks()
  m.calls.length = 0
  m.claimEqs.length = 0
  m.revertEqs.length = 0
  m.claimAnswer.current = { rev: 7 }
  m.revertAnswer.current = { data: [{ id: '5ab00000-0000-4000-8000-0000000000a1' }], error: null }
  m.clear.mockImplementation(async () => { m.calls.push('clear') })
  m.recover.mockImplementation(async () => { m.calls.push('recover'); return 'not_pending' })
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('reopenRenewal marker release', () => {
  it('a failed marker stamp reverts the submission to rejected, then releases a marker the stamp may have committed', async () => {
    m.stamp.mockResolvedValue(STAMP_FAILED)
    const res = await reopenRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1' })
    expect(res).toEqual({ error: 'Could not reopen the submission. Please retry.' })
    expect(m.calls).toEqual(['claim', 'revert', 'clear'])
    expect(m.clear).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ id: '5ab00000-0000-4000-8000-0000000000a1', employee_id: 'emp-1', document_type_id: 'type-A' }))
    expect(m.recover).not.toHaveBeenCalled()
  })
})

describe('reopenRenewal revision fences (R4b)', () => {
  // Catches: a reopen that read rejection R1, then R2 was filed over it, flipping R2 back to pending with R1's reason.
  it('the forward reopen is fenced on the rejected revision it read and asks for its own rev back', async () => {
    m.stamp.mockResolvedValue({ ok: true })
    expect(await reopenRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1' })).toEqual({ ok: true, outcome: 'reopened' })
    expect(m.claimEqs).toEqual(expect.arrayContaining([['id', '5ab00000-0000-4000-8000-0000000000a1'], ['status', 'rejected'], ['rev', 5]]))
  })

  it('a forward reopen that misses (the row changed since it was opened) is the existing stale-row answer and writes nothing else', async () => {
    m.claimAnswer.current = null
    expect(await reopenRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1' })).toEqual({ error: 'This submission was already decided.' })
    expect(m.stamp).not.toHaveBeenCalled()
    expect(m.calls).toEqual(['claim'])
  })

  // Catches: the revert (id + status only) undoing a LATER state, e.g. a second rejection of the same row.
  it('the revert matches status pending AND the rev the reopen itself produced, and restores what was read at the rejected revision', async () => {
    m.stamp.mockResolvedValue(STAMP_FAILED)
    await reopenRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1' })
    expect(m.revertEqs).toEqual(expect.arrayContaining([['id', '5ab00000-0000-4000-8000-0000000000a1'], ['status', 'pending'], ['rev', 7]]))
    expect(m.revertPatch.current).toMatchObject({ status: 'rejected', rejected_reason: 'typo', decided_by: 'u1', decided_at: '2026-11-02T00:00:00Z' })
  })

  // Catches: a missed revert leaving the row pending WITHOUT its marker (the stamp failed, then a promise edit bumped rev), reported as a plain failure.
  it('a revert that matches nothing runs the stamp recovery, still clears, answers the neutral "changed" sentence, and sends nothing', async () => {
    m.stamp.mockResolvedValue(STAMP_FAILED)
    m.revertAnswer.current = { data: [], error: null }
    const res = await reopenRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1' })
    expect(res).toEqual({ error: CHANGED_WHILE_SAVING })
    expect(m.calls).toEqual(['claim', 'revert', 'recover', 'clear'])
    expect(m.recover).toHaveBeenCalledWith(expect.anything(), { submissionId: '5ab00000-0000-4000-8000-0000000000a1', actorUserId: 'u1' })
    expect(m.notify).not.toHaveBeenCalled()
    expect(m.guardNotify).not.toHaveBeenCalled()
    expect(m.audit).not.toHaveBeenCalled()
  })

  it.each([
    ['an error', { data: null, error: { message: 'connection reset' } }],
    ['a throw', 'throw' as const],
  ])('a revert that fails with %s runs no recovery (only a zero-row miss proves the row moved) and keeps the plain retry answer', async (_n, answer) => {
    m.stamp.mockResolvedValue(STAMP_FAILED)
    m.revertAnswer.current = answer
    expect(await reopenRenewal({ submissionId: '5ab00000-0000-4000-8000-0000000000a1' })).toEqual({ error: 'Could not reopen the submission. Please retry.' })
    expect(m.recover).not.toHaveBeenCalled()
    expect(m.calls).toEqual(['claim', 'revert', 'clear'])
  })
})
