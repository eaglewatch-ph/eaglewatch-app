import { describe, it, expect, vi, beforeEach } from 'vitest'

// reopenRenewal claims rejected -> pending, then stamps the marker. When the stamp fails its first write may still have
// committed with the response lost, so after reverting the submission to rejected the marker must be released too:
// a rejected submission left holding the record's marker blocks the guard's next renewal for that document.
const m = vi.hoisted(() => ({
  calls: [] as string[],
  stamp: vi.fn(),
  clear: vi.fn(),
}))

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSectionEdit: vi.fn(async () => ({ ok: true, access: { userId: 'u1' } })) }))
vi.mock('@/lib/rate-limit/wrap', () => ({
  withRateLimit: (_n: unknown, fn: (user: unknown, ...a: any[]) => unknown) => (...a: any[]) => fn({ id: 'u1' }, ...a),
  gate: vi.fn(async () => ({ allowed: true })),
}))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: vi.fn(async () => {}) }))
vi.mock('@/lib/notifications/supervisor-notify', () => ({ notifySupervisors: vi.fn(async () => {}) }))
vi.mock('@/lib/doc201/renewal-notify', () => ({ notifyGuardRenewalDecided: vi.fn(async () => {}), notifyGuardRenewalReopened: vi.fn(async () => {}) }))
vi.mock('@/lib/doc201/renewal-server', () => ({ clearMarkerAndStub: m.clear, stampPendingMarker: m.stamp }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: (table: string) => {
      let op = 'select'
      const q: any = {
        select: () => q, eq: () => q, gt: () => q, limit: () => q,
        update: () => { op = 'update'; return q },
        maybeSingle: async () => {
          if (table === 'doc201_renewal_submissions' && op === 'update') { m.calls.push('claim'); return { data: { id: 'sub-1' }, error: null } }
          if (table === 'doc201_renewal_submissions') {
            return { data: { id: 'sub-1', status: 'rejected', employee_id: 'emp-1', document_type_id: 'type-A', detachment_id: null, submitted_by: 'u2',
              submitted_at: '2026-11-01T00:00:00Z', rejected_reason: 'typo', decided_by: 'u1', decided_at: '2026-11-02T00:00:00Z',
              document_types: { key: 'nbi', label: 'NBI' }, employees: { full_name: 'Juan' } }, error: null }
          }
          return { data: null, error: null }
        },
        then: (res: (v: unknown) => void) => {
          if (table === 'doc201_renewal_submissions' && op === 'update') m.calls.push('revert')
          return res({ data: table === 'doc201_renewal_submissions' && op === 'select' ? [] : null, error: null })
        },
      }
      return q
    },
  }),
}))

import { reopenRenewal } from '../actions'

beforeEach(() => {
  vi.clearAllMocks()
  m.calls.length = 0
  m.clear.mockImplementation(async () => { m.calls.push('clear') })
})

describe('reopenRenewal marker release', () => {
  it('a failed marker stamp reverts the submission to rejected, then releases a marker the stamp may have committed', async () => {
    m.stamp.mockResolvedValue({ error: 'Could not save the submission. Please try again.' })
    const res = await reopenRenewal({ submissionId: 'sub-1' })
    expect(res).toEqual({ error: 'Could not reopen the submission. Please retry.' })
    expect(m.calls).toEqual(['claim', 'revert', 'clear'])
    expect(m.clear).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ id: 'sub-1', employee_id: 'emp-1', document_type_id: 'type-A' }))
  })
})
